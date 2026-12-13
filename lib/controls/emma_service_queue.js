'use strict';
const { deviceType, dataType } = require(`${__dirname}/../types.js`);
const { touJsonToRegisters, touRegistersToJson } = require(`${__dirname}/utils.js`);

// ---------------------------------------------------------------------------
// ServiceQueueMap
// ---------------------------------------------------------------------------

class ServiceQueueMap {
	constructor(adapterInstance, emma) {
		this.adapter = adapterInstance;
		this.log = this.adapter.logger;
		this.inverterInfo = emma;
		this._modbusClient = null;
		this._serviceMap = new Map();
		this._eventMap = new Map();
		this._initialized = false;
		this._name = 'emma control';

		this.serviceFields = [
			{
				state: { id: 'battery.ESSControlMode', name: 'ESS control mode', type: 'number', unit: '', role: 'level', desc: 'reg:40000, len:1' },
				type: deviceType.battery,
				fn: async event => {
					let ret = false;
					if (event.value > 6) {
						event.value = 2;
					}
					if (event.value < 2 || event.value === 3) {
						event.value = 2;
					}
					if (this.isTestMode()) {
						this.log.info(`${this._name}: the test mode is active, so the ESS control mode is always written to register 47086`);
						ret = await this._writeRegisters(47086, dataType.numToArray(event.value, dataType.uint16));
					} else {
						ret = await this._writeRegisters(40000, dataType.numToArray(event.value, dataType.uint16));
						/*
						if (ret) {
							this.inverterInfo.instance.stateCache.set(`emma.${event.id}`, event.value, { type: 'number' });
						}
						*/
					}
					return ret;
				},
			},
			{
				state: {
					id: 'battery.tou.preferredUseOfSurplusPvPower',
					name: '[Time of Use mode] Preferred use of surplus PV power',
					type: 'boolean',
					unit: '',
					role: 'switch.enable',
					desc: 'reg: 40001, len: 1',
				},
				type: deviceType.battery,
				fn: async event => {
					let ret = false;
					if (this.isTestMode()) {
						this.log.info(`${this._name}: the test mode is active, so the maximum power for charging batteries from grid not transferred`);
						ret = true;
					} else {
						ret = await this._writeRegisters(40001, event.value === true ? [1] : [0]);
					}
					/*
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`emma.${event.id}`, event.value);
					}
					*/
					return ret;
				},
			},
			{
				state: {
					id: 'battery.tou.maximumPowerForChargingFromGrid',
					name: '[Time of Use mode] Maximum power for charging batteries from grid',
					type: 'number',
					unit: 'kW',
					role: 'level.power',
					desc: 'reg: 40002, len: 2',
				},
				type: deviceType.battery,
				decimals: true,
				fn: async event => {
					let ret = false;
					if (event.value > 50) {
						event.value = 50;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					event.value = Math.round(event.value * 1000) / 1000; // max. 3 Nachkommastellen = 1 W

					if (this.isTestMode()) {
						this.log.info(`${this._name}: the test mode is active, so the maximum power for charging batteries from grid not transferred`);
						ret = true;
					} else {
						ret = await this._writeRegisters(40002, dataType.numToArray(Math.round(event.value * 1000), dataType.uint32));
					}
					return ret;
				},
			},
			// --- reg 40004: TOU Charge/Discharge time windows (user-friendly JSON) ---
			{
				state: {
					id: 'battery.tou.chargeDischargeTimeWindows',
					name: '[Time of Use mode] Charge/discharge time windows',
					type: 'string',
					unit: '',
					role: 'json',
					desc:
						'reg: 40004, len: 43 | JSON array, max 14 segments. ' +
						'Each: {"start":"HH:MM","end":"HH:MM","mode":"charge|discharge","days":["Mon","Tue",...]}. ' +
						'Days: Mon Tue Wed Thu Fri Sat Sun',
				},
				type: deviceType.battery,
				fn: async (event, service) => {
					let words;
					try {
						words = touJsonToRegisters(event.value);
					} catch (err) {
						//only one warning for the same error
						if (service.errorCount === 0) {
							this.log.warn(`${this._name}: TOU time window invalid – ${err.message}`);
						}
						return false;
					}
					const ret = await this._writeRegisters(40004, words);
					if (ret) {
						this.log.debug(`${this._name}: TOU time windows written (${words[0]} segment(s))`);
					}
					return ret;
				},
			},
			// --- Issue #285: Limited feed-in / power control at the grid connection point ---
			{
				state: {
					id: 'grid.activePowerControlMode',
					name: '[Limited feed-in] Power control mode at grid connection point (0: unlimited, 5: zero power, 6: limited feed-in (W), 7: limited feed-in (%))',
					type: 'number',
					unit: '',
					role: 'level',
					desc: 'reg: 40100, len: 1',
				},
				type: deviceType.gridPowerControl,
				fn: async event => {
					const allowed = [0, 5, 6, 7];
					if (!allowed.includes(event.value)) {
						event.value = 0;
					}
					const ret = await this._writeRegisters(40100, dataType.numToArray(event.value, dataType.uint16));
					return ret;
				},
			},
			{
				state: {
					id: 'grid.limitationMode',
					name: '[Limited feed-in] Limitation mode (0: total power, 1: single-phase power)',
					type: 'number',
					unit: '',
					role: 'level',
					desc: 'reg: 40101, len: 1',
				},
				type: deviceType.gridPowerControl,
				fn: async event => {
					if (event.value !== 0 && event.value !== 1) {
						event.value = 0;
					}
					const ret = await this._writeRegisters(40101, dataType.numToArray(event.value, dataType.uint16));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`emma.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			{
				state: {
					id: 'grid.maximumFeedGridPower',
					name: '[Limited feed-in] Maximum grid feed-in power',
					type: 'number',
					unit: 'kW',
					role: 'level.power',
					desc: 'reg: 40107, len: 2',
				},
				type: deviceType.gridPowerControl,
				decimals: true,
				fn: async event => {
					if (event.value > 50) {
						event.value = 50;
					}
					if (event.value < -1) {
						event.value = -1;
					}
					event.value = Math.round(event.value * 1000) / 1000; // max. 3 Nachkommastellen = 1 W
					const watt = event.value < 0 ? -1 : Math.round(event.value * 1000);
					const ret = await this._writeRegisters(40107, dataType.numToArray(watt, dataType.int32));

					return ret;
				},
			},
			{
				state: {
					id: 'grid.maximumFeedGridPower_percent',
					name: '[Limited feed-in] Maximum grid feed-in power %',
					type: 'number',
					unit: '%',
					role: 'level',
					desc: 'reg: 40109, len: 1',
				},
				type: deviceType.gridPowerControl,
				fn: async event => {
					if (event.value > 100) {
						event.value = 100;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					const ret = await this._writeRegisters(40109, dataType.numToArray(event.value * 10, dataType.uint16));

					return ret;
				},
			},
			{
				state: {
					id: 'grid.threePhaseImbalanceControl',
					name: '[Limited feed-in] Three-phase imbalance control (0: disabled, 1: enabled)',
					type: 'boolean',
					unit: '',
					role: 'switch.enable',
					desc: 'reg: 40110, len: 1',
				},
				type: deviceType.gridPowerControl,
				fn: async event => {
					const ret = await this._writeRegisters(40110, event.value === true ? [1] : [0]);
					/*
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`emma.${event.id}`, event.value === true ? 1 : 0);
					}
					*/
					return ret;
				},
			},
			// --- Issue #285: SmartGuard ---
			{
				state: {
					id: 'smartGuard.powerSupplyConfiguration',
					name: '[SmartGuard] Power supply configuration (0: none, 1: mains only, 2: mains + generator, 3: generator only)',
					type: 'number',
					unit: '',
					role: 'level',
					desc: 'reg: 41214, len: 1',
				},
				fn: async event => {
					const allowed = [0, 1, 2, 3];
					if (!allowed.includes(event.value)) {
						event.value = 0;
					}
					const ret = await this._writeRegisters(41214, dataType.numToArray(event.value, dataType.uint16));
					return ret;
				},
			},
			{
				state: {
					id: 'smartGuard.considerMainsFaultyIf',
					name: '[SmartGuard] Consider mains to be faulty if (0: open, 1: closed)',
					type: 'boolean',
					unit: '',
					role: 'switch.enable',
					desc: 'reg: 41215, len: 1',
				},
				fn: async event => {
					const ret = await this._writeRegisters(41215, event.value === true ? [1] : [0]);

					return ret;
				},
			},
		];
	}

	async _init() {
		if (this.inverterInfo.instance) {
			for (const item of this.serviceFields) {
				if (item?.state) {
					if (item.type == deviceType.gridPowerControl && !this.inverterInfo?.meter) {
						item.state.write = false;
					}
					this._serviceMap.set(item.state.id, item);
				}
			}

			for (const entry of this._serviceMap.values()) {
				const path = `emma.control.`;
				await this._initState(path, entry.state);
				if (entry.state.write !== false) {
					//get previous unacknowledged state
					const state = await this.adapter.getState(path + entry.state.id);
					if (state && state.ack === false) {
						this.set(entry.state.id, state);
					}
				}
			}

			// Pre-populate TOU state by reading current register values from the device
			/*
			try {
				const touData = await this._readHoldingRegisters(40004, 43);
				if (touData && touData.length >= 43) {
					const jsonStr = touRegistersToJson(touData);
					const touStateId = 'emma.control.battery.tou.chargeDischargeTimeWindows';
					const existing = await this.adapter.getState(touStateId);
					// Only write back if state is empty / never set (avoid overwriting a pending user edit)
					if (!existing || existing.val === null || existing.val === '' || existing.val === '[]') {
						await this.adapter.setState(touStateId, { val: jsonStr, ack: true });
						this.log.info(`${this._name}: TOU time windows read from device and stored in state`);
					}
				}
			} catch (err) {
				this.log.debug(`${this._name}: Could not read TOU registers on init: ${err.message}`);
			}
			*/

			if (this.adapter.settings?.cb.tou) {
				const essControlMode = await this._readHoldingRegisters(40000, 1);
				if (essControlMode && essControlMode[0] !== 5) {
					const touStateId = 'emma.control.battery.tou.chargeDischargeTimeWindows';
					const existing = await this.adapter.getState(touStateId);
					// Only write default tou if state is empty / never set (avoid overwriting a pending user edit)
					if (!existing || existing.val === null || existing.val === '' || existing.val === '[]') {
						try {
							const words = touJsonToRegisters([
								{
									start: '00:00',
									end: '23:59',
									mode: 'charge',
									days: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
								},
							]);
							if (await this._writeRegisters(40004, words)) {
								this.inverterInfo.instance.addHoldingRegisters(40004, words);
								this.log.info(`${this._name}: The default TOU setting are transferred`);
							}
						} catch (err) {
							this.log.warn(`${this._name}: TOU time window invalid for default setting – ${err.message}`);
						}
					}
				}
			}
			this.adapter.subscribeStates(`emma.control*`);
			this._initialized = true;
		}

		if (this._initialized) {
			this.log.info(`${this._name}: service queue initialized`);
		}
	}

	/**
	 * Checks if the device is in test mode
	 * @returns {boolean} True if the device is in test mode, false otherwise
	 */
	isTestMode() {
		return this.inverterInfo.instance?.isTestMode() || false;
	}

	/**
	 * @description Check if the value of the event is a number and optionally round it to the nearest integer.
	 * @param {object} event The event object
	 * @param {boolean} [round] If true, the value is rounded to the nearest integer
	 * @returns {boolean} True if the value is a number, false otherwise
	 */
	isNumber(event, round = true) {
		if (isNaN(event.value)) {
			return false;
		}
		if (round) event.value = Math.round(event.value);
		return true;
	}

	get(id) {
		return this._eventMap.get(id);
	}

	set(id, state) {
		const service = this._serviceMap.get(id);
		if (state && service) {
			if (state.val !== null && !state.ack) {
				this.log.info(`${this._name}: Event - state: emma.control.${id} changed: ${state.val} ack: ${state.ack}`);
				const event = this._eventMap.get(id);
				service.errorCount = 0;
				if (event) {
					event.value = state.val;
					event.ack = false;
				} else {
					this._eventMap.set(id, { id: id, value: state.val, ack: false });
				}
			}
		}
	}

	/**
	 * Processes pending events in the service queue and attempts to execute their associated functions.
	 *
	 * @async
	 * @param {object} modbusClient - The modbus client instance used for communication.
	 *
	 * @description This function iterates over the events in the service queue, checking whether each event
	 * can be processed. It verifies conditions such as battery presence and running status, and checks if the
	 * event value is a number when required. If the event is successfully processed, it acknowledges the event
	 * by setting its state in the adapter and removes it from the event map. If the event cannot be processed
	 * after multiple attempts, it is discarded. The function initializes the service queue if it is not already
	 * initialized and the adapter is connected.
	 */

	async process(modbusClient) {
		this._modbusClient = modbusClient;

		if (this._initialized) {
			let count = 0;
			for (const event of this._eventMap.values()) {
				if (event.ack) {
					continue;
				} //allready done
				const service = this._serviceMap.get(event.id);
				if (!service.errorCount) {
					service.errorCount = 0;
				}
				if (event.value !== null && service.fn) {
					//check if battery is present and running
					if (service.state.type === 'number') {
						if (!this.isNumber(event, service.decimals !== true)) {
							this.log.warn(
								`${this._name}: Event is discarded because the value ${event.value} is not a number. State: emma.control.${event.id}`,
							);
							this._eventMap.delete(event.id); //forget the event
							continue;
						}
					}
					count++;
					if (await service.fn(event, service)) {
						service.errorCount = 0;
						try {
							event.ack = true;
							await this.adapter.setState(`emma.control.${event.id}`, { val: event.value, ack: true });
							this._eventMap.delete(event.id);
							this.log.info(`${this._name}: write state emma.control.${event.id} : ${event.value} ack: true`);
						} catch {
							this.log.warn(`${this._name}: Can not write state emma.control.${event.id}`);
						}
					} else {
						service.errorCount++;
						if (service.errorCount > 1) {
							this._eventMap.delete(event.id); //forget it
							this.log.warn(`${this._name}: Event is discarded because it could not be processed. State: emma.control.${event.id}`);
						}
					}
				}
				if (count > 1) {
					break;
				} //max 2 Events
			}
		}
		if (!this._initialized && this.adapter.isConnected) {
			await this._init();
		}
	}

	async _writeRegisters(address, data) {
		try {
			this.log.debug(`Try to write data to id/address/length ${this.inverterInfo.instance.modbusId}/${address}/${data.length}`);
			await this._modbusClient.writeRegisters(this.inverterInfo.instance.modbusId, address, data);
			this.inverterInfo.instance.addHoldingRegisters(address, data); //write also to the modbus read cache
			return true;
		} catch (err) {
			this.log.debug(
				`Error while writing to ${this._modbusClient.ipAddress} [Reg: ${address}, Len: ${data.length}, modbusID: ${this.inverterInfo.instance.modbusId}] with: ${err.message}`,
			);
		}
	}

	async _readHoldingRegisters(address, length) {
		try {
			this.log.debug(`Try to read data to id/address/length ${this.inverterInfo.instance.modbusId}/${address}/${length}`);
			const data = await this._modbusClient.readHoldingRegisters(this.inverterInfo.instance.modbusId, address, length);
			return data;
		} catch (err) {
			this.log.debug(
				`Error while reading from ${this._modbusClient.ipAddress} [Reg: ${address}, Len: ${length}, modbusID: ${this.inverterInfo.instance.modbusId}] with: ${err.message}`,
			);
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
				write: state.write ?? true,
			},
			native: {},
		});
	}
}

module.exports = { ServiceQueueMap, touJsonToRegisters, touRegistersToJson };
