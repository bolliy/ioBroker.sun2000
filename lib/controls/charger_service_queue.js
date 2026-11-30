'use strict';
const { dataType } = require(`${__dirname}/../types.js`);

// ---------------------------------------------------------------------------
// Declarative control definitions
//   reg     : first register (all SCharger/SmartAcGun values are U32 = 2 registers)
//   gain    : value * gain is written (default 1)
//   min/max : clamp (max may be a function(queue) -> number)
//   allowed : list of allowed values (event is discarded otherwise)
//   bool    : boolean state, written as 0/1
// The read-back state has the same id as the control state, but lies one level
// above `control.` (e.g. <path>.dynamicPowerThreshold <-> <path>.control.dynamicPowerThreshold)
//
// Deliberately NOT included (can do real damage if set wrong): factory reset 40034,
// network 40008-40021, grounding 40006, AC wiring 40036, contactor mode 40032,
// main breaker 40004, undervoltage alarm 40204/40206.
// ---------------------------------------------------------------------------

/** SCharger (charger unit) */
const CHARGER_CONTROLS = [
	{
		state: {
			id: 'dynamicPowerThreshold',
			name: 'Maximum charging power (dynamic power threshold)',
			type: 'number',
			unit: 'kW',
			role: 'level.power',
			desc: 'reg: 40000, len: 2',
		},
		reg: 40000,
		gain: 10,
		min: 0,
		max: queue => queue._cache('ratedPower') ?? 22,
	},
];

/** SmartAcGun (gun unit) - all registers confirmed by a write test in huawei-solar-lib PR #42 */
const GUN_CONTROLS = [
	{
		state: { id: 'workMode', name: 'Gun work mode (0 or 1)', type: 'number', unit: '', role: 'level', desc: 'reg: 41000, len: 2' },
		reg: 41000,
		allowed: [0, 1], // 2 is rejected by the device
	},
	{
		state: { id: 'maxCurrent', name: 'Gun max. current', type: 'number', unit: 'A', role: 'level.current', desc: 'reg: 41002, len: 2' },
		reg: 41002,
		gain: 10,
		min: 6,
		max: 32,
	},
	{
		state: {
			id: 'singleThreePhaseSwitch',
			name: 'Single/three phase switching',
			type: 'boolean',
			unit: '',
			role: 'switch.enable',
			desc: 'reg: 41004, len: 2',
		},
		reg: 41004,
		bool: true,
	},
	{
		state: {
			id: 'lockControlMode',
			name: 'Gun lock mode (0: always locked, 1: while charging, 2: on plug-in)',
			type: 'number',
			unit: '',
			role: 'level',
			desc: 'reg: 41006, len: 2',
		},
		reg: 41006,
		allowed: [0, 1, 2],
	},
	{
		state: {
			id: 'dynamicPowerControl',
			name: 'Dynamic power control',
			type: 'boolean',
			unit: '',
			role: 'switch.enable',
			desc: 'reg: 41020, len: 2',
		},
		reg: 41020,
		bool: true,
	},
];

class ChargerServiceQueue {
	/**
	 * @param {object} adapterInstance ioBroker adapter
	 * @param {object} device device entry of adapter.devices (needs .path and .instance)
	 * @param {string} name name for log messages
	 * @param {Array} controls one of CHARGER_CONTROLS / GUN_CONTROLS
	 */
	constructor(adapterInstance, device, name, controls) {
		this.adapter = adapterInstance;
		this.log = adapterInstance.logger;
		this.device = device;
		this._name = `${name} ${device?.index ?? ''}`.trim();
		this._controls = controls;
		this._serviceMap = new Map();
		this._eventMap = new Map();
		this._modbusClient = null;
		this._initialized = false;
	}

	get _path() {
		return `${this.device.path}.control.`;
	}

	/**
	 * value of a read-back state of the same device
	 * @param id
	 */
	_cache(id) {
		return this.device.instance?.stateCache.get(`${this.device.path}.${id}`)?.value;
	}

	async _init() {
		if (!this.device.instance) return;
		for (const item of this._controls) {
			this._serviceMap.set(item.state.id, item);
			await this._initState(this._path, item.state);
			// pick up a previously unacknowledged write
			const state = await this.adapter.getState(this._path + item.state.id);
			if (state && state.ack === false) this.set(item.state.id, state);
		}
		this.adapter.subscribeStates(`${this._path}*`);
		this._initialized = true;
		this.log.info(`${this._name}: service queue initialized`);
	}

	set(id, state) {
		const service = this._serviceMap.get(id);
		if (!state || !service || state.val === null || state.ack) return;
		this.log.info(`${this._name}: Event - state: ${this._path}${id} changed: ${state.val} ack: ${state.ack}`);
		service.errorCount = 0;
		const event = this._eventMap.get(id);
		if (event) {
			event.value = state.val;
			event.ack = false;
		} else {
			this._eventMap.set(id, { id, value: state.val, ack: false });
		}
	}

	/**
	 * returns the raw register number, or null if the event has to be discarded
	 * @param service
	 * @param event
	 */
	_prepare(service, event) {
		if (service.bool) {
			const on = event.value === true || event.value === 1 || event.value === 'true';
			event.value = on;
			return on ? 1 : 0;
		}
		let v = Number(event.value);
		if (event.value === '' || isNaN(v)) return null;
		if (service.allowed) return service.allowed.includes(v) ? v : null;
		const max = typeof service.max === 'function' ? service.max(this) : service.max;
		if (max !== undefined && v > max) v = max;
		if (service.min !== undefined && v < service.min) v = service.min;
		const gain = service.gain ?? 1;
		v = Math.round(v * gain) / gain;
		event.value = v;
		return Math.round(v * gain);
	}

	/**
	 * Called from DriverBase.updateStates (not for the high refresh cycle).
	 * Max. 2 events per cycle, an event is dropped after two failed tries.
	 * @param {object} modbusClient client with the right unit id already set
	 */
	async process(modbusClient) {
		this._modbusClient = modbusClient;
		if (this._initialized) {
			let count = 0;
			for (const event of [...this._eventMap.values()]) {
				if (event.ack) continue;
				const service = this._serviceMap.get(event.id);
				const raw = this._prepare(service, event);
				if (raw === null) {
					this.log.warn(`${this._name}: Event is discarded because the value ${event.value} is not valid. State: ${this._path}${event.id}`);
					this._eventMap.delete(event.id);
					continue;
				}
				count++;
				if (await this._writeRegisters(service.reg, dataType.numToArray(raw, dataType.uint32))) {
					service.errorCount = 0;
					event.ack = true;
					this._afterWrite(service, raw);
					try {
						await this.adapter.setState(this._path + event.id, { val: event.value, ack: true });
						this._eventMap.delete(event.id);
						this.log.info(`${this._name}: write state ${this._path}${event.id} : ${event.value} ack: true`);
					} catch {
						this.log.warn(`${this._name}: Can not write state ${this._path}${event.id}`);
					}
				} else {
					service.errorCount = (service.errorCount ?? 0) + 1;
					if (service.errorCount > 1) {
						this._eventMap.delete(event.id);
						this.log.warn(`${this._name}: Event is discarded because it could not be processed. ${this._path}${event.id}`);
					}
				}
				if (count > 1) break;
			}
		}
		if (!this._initialized && this.adapter.isConnected) {
			await this._init();
		}
	}

	/**
	 * update the read cache and the read-back state (only if it already exists)
	 * @param service
	 * @param raw
	 */
	_afterWrite(service, raw) {
		const instance = this.device.instance;
		if (!instance) return;
		instance.addHoldingRegisters(service.reg, dataType.numToArray(raw, dataType.uint32));
		const key = `${this.device.path}.${service.state.id}`;
		if (instance.stateCache.get(key) !== undefined) {
			instance.stateCache.set(key, raw / (service.gain ?? 1), { type: 'number' });
		}
	}

	async _writeRegisters(address, data) {
		try {
			this.log.debug(`Try to write data to id/address/length ${this._modbusClient.id}/${address}/${data.length}`);
			await this._modbusClient.writeRegisters(address, data);
			return true;
		} catch (err) {
			this.log.debug(
				`Error while writing to ${this._modbusClient.ipAddress} [Reg: ${address}, Len: ${data.length}, modbusID: ${this._modbusClient.id}] with: ${err.message}`,
			);
			return false;
		}
	}

	async _initState(path, state) {
		await this.adapter.extendObject(path + state.id, {
			type: 'state',
			common: {
				name: state.name,
				type: state.type,
				role: state.role,
				unit: state.unit,
				desc: state.desc,
				read: true,
				write: true,
			},
			native: {},
		});
	}
}

module.exports = { ChargerServiceQueue, CHARGER_CONTROLS, GUN_CONTROLS };
