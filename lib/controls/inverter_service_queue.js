'use strict';

const { deviceType, driverClasses, dataType, getDeviceStatusInfo, batteryStatus } = require(`${__dirname}/../types.js`);
const tools = require(`${__dirname}/../tools.js`);
const { touJsonToRegisters, peakJsonToRegisters } = require(`${__dirname}/utils.js`);

// What is checked to decide whether the system is awake (see _wakeUpInverterIfNeeded)
const WAKE_PROBES = {
	battery: {
		label: 'battery',
		address: 37762, // battery runningStatus
		cacheValue: self => self.inverterInfo?.instance.stateCache.get(`${self.inverterInfo.path}.battery.runningStatus`)?.value,
		isAwake: status => status === 1 || status === 2, // STANDBY or RUNNING
		describe: status => batteryStatus[status] ?? String(status),
	},
	inverter: {
		label: 'inverter',
		address: 32089, // inverter deviceStatus
		cacheValue: self => self.inverterInfo?.instance.stateCache.get(`${self.inverterInfo.path}.deviceStatus`)?.value,
		// Only the standby states need a wake-up. Shutdown states are not touched (could be a manual shutdown)
		isShutdown: status => status >= 0x0300 && status <= 0x0308,
		isAwake: status => status > 0x0003 && status !== 0x030c && status !== 0xa000,
		describe: status => `${getDeviceStatusInfo(status)} (0x${status.toString(16).padStart(4, '0')})`,
	},
};

class ServiceQueueMap {
	constructor(adapterInstance, device) {
		this.adapter = adapterInstance;
		this.log = this.adapter.logger;
		this.inverterInfo = device;
		this._modbusClient = null;
		this._serviceMap = new Map();
		this._eventMap = new Map();
		this._initialized = false;
		this._name = `inverter ${this.inverterInfo?.index} control`;
		this._lastWakeUpTry = 0; // timestamp of the last wake-up attempt via reset (reg 40205)

		this.serviceFields = [
			{
				state: {
					id: 'startup',
					name: 'startup inverter',
					type: 'boolean',
					role: 'button',
					desc: 'reg: 40200, len: 1',
					read: false,
				},
				type: deviceType.inverter,
				deactiveIfEmmaAvailable: true,
				fn: async event => {
					let ret = false;
					if (event.value === true) {
						ret = await this._writeRegisters(40200, [0]);
					}
					return ret;
				},
			},
			{
				state: {
					id: 'shutdown',
					name: 'shutdown inverter',
					type: 'boolean',
					role: 'button',
					desc: 'reg: 40201, len: 1',
					read: false,
				},
				deactiveIfEmmaAvailable: true,
				type: deviceType.inverter,
				fn: async event => {
					let ret = false;
					if (event.value === true) {
						ret = await this._writeRegisters(40201, [0]);
					}
					return ret;
				},
			},
			{
				state: {
					id: 'wakeUp',
					name: 'wake up inverter and Battery',
					type: 'boolean',
					role: 'button',
					desc: 'internal function',
					read: false,
				},
				//deactiveIfEmmaAvailable: true,
				type: deviceType.inverter,
				retries: 0, //only try once
				fn: async event => {
					let ret = false;
					if (event.value === true) {
						ret = await this._wakeUpInverterIfNeeded();
					}
					//event.refuse = true;
					return ret;
				},
			},
			{
				state: { id: 'battery.chargeFromGridFunction', name: 'Charge from grid', type: 'boolean', role: 'switch.enable', desc: 'reg: 47087, len: 1' },
				//type: deviceType.gridPowerControl,
				//deactiveIfEmmaAvailable: true,
				//It is currently unknown whether the ChargeFromGrid(AC) does not work when using the Emma.
				type: deviceType.inverter,
				fn: async event => {
					let ret = await this._writeRegisters(47087, event.value === true ? [1] : [0]);
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value === true ? 1 : 0);
					}
					return ret;
				},
			},
			{
				state: {
					id: 'battery.maximumChargingPower',
					name: 'Maximum charging power',
					type: 'number',
					unit: 'W',
					role: 'level.power',
					desc: 'reg: 47075, len: 2',
				},
				type: deviceType.battery,
				fn: async event => {
					const max = this.inverterInfo.instance.stateCache.get(`${this.inverterInfo.path}.battery.maximumChargePower`)?.value ?? 2500;
					if (event.value > max) {
						event.value = max;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					const ret = await this._writeRegisters(47075, dataType.numToArray(event.value, dataType.uint32));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			{
				state: {
					id: 'battery.maximumDischargingPower',
					name: 'Maximum discharge power',
					type: 'number',
					unit: 'W',
					role: 'level.power',
					desc: 'reg: 47077, len: 2',
				},
				type: deviceType.battery,
				fn: async event => {
					const max = this.inverterInfo.instance.stateCache.get(`${this.inverterInfo.path}.battery.maximumDischargePower`)?.value ?? 2500;
					if (event.value > max) {
						event.value = max;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					const ret = await this._writeRegisters(47077, dataType.numToArray(event.value, dataType.uint32));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			/* @deprecated
			 */
			{
				state: {
					id: 'battery.chargingCutoffCapacity',
					name: 'Charging cutoff capacity',
					type: 'number',
					unit: '%',
					role: 'level.max',
					desc: 'reg: 47081, len: 1',
				},
				type: deviceType.battery,
				fn: async event => {
					if (event.value > 100) {
						event.value = 100;
					}
					if (event.value < 90) {
						event.value = 90;
					}
					const ret = await this._writeRegisters(47081, dataType.numToArray(event.value * 10, dataType.uint16));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			{
				state: {
					id: 'battery.dischargeCutoffCapacity',
					name: 'Discharge cutoff capacity',
					type: 'number',
					unit: '%',
					role: 'level.min',
					desc: 'reg: 47082, len: 1',
				},
				type: deviceType.battery,
				fn: async event => {
					if (event.value > 20) {
						event.value = 20;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					const ret = await this._writeRegisters(47082, dataType.numToArray(event.value * 10, dataType.uint16));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			{
				state: {
					id: 'battery.gridChargeCutoffSOC',
					name: 'Grid charge cutoff SOC',
					type: 'number',
					unit: '%',
					role: 'level',
					desc: 'reg:47088, len:1',
				},
				type: deviceType.battery,
				fn: async event => {
					if (event.value > 100) {
						event.value = 100;
					}
					if (event.value < 20) {
						event.value = 20;
					}
					const ret = await this._writeRegisters(47088, dataType.numToArray(event.value * 10, dataType.uint16));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			{
				state: { id: 'battery.workingModeSettings', name: 'Working mode settings', type: 'number', unit: '', role: 'level', desc: 'reg:47086, len:1' },
				type: deviceType.battery,
				fn: async event => {
					if (event.value > 5) {
						event.value = 2;
					}
					if (event.value < 0) {
						event.value = 2;
					}

					const ret = await this._writeRegisters(47086, dataType.numToArray(event.value, dataType.uint16));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			{
				state: {
					id: 'battery.powerOfChargeFromGrid',
					name: 'Power of charge from grid',
					type: 'number',
					unit: 'W',
					role: 'level.power',
					desc: 'reg: 47242, len: 2',
				},
				type: deviceType.battery,
				fn: async event => {
					const max = this.inverterInfo.instance.stateCache.get(`${this.inverterInfo.path}.battery.maximumChargePower`)?.value ?? 2500;
					if (event.value > max) {
						event.value = max;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					return await this._writeRegisters(47242, dataType.numToArray(event.value, dataType.uint32));
				},
			},
			/*
			{
				state: { id: 'battery.forcedChargingAndDischargingPower', name: 'Forced charging and discharging power', type: 'number', unit: 'W', role: 'level.power', desc: 'reg: 47084, len: 2'},
				type : deviceType.battery,
				fn: async event => {
					const max = this.inverterInfo.instance.stateCache.get(this.inverterInfo.path+'.battery.maximumChargePower')?.value ?? 2500;
					if (event.value > max) event.value = max;
					if (event.value < -max) event.value = -max;
					return await this._writeRegisters(47084,dataType.numToArray(event.value,dataType.int32));
				}
			},
			*/
			/*
			{
				state: { id: 'battery.maximumPowerOfChargeFromGrid', name: 'Maximum power of charge from grid', type: 'number', unit: 'W', role: 'level.power', desc: 'reg: 47244, len: 2'},
				type : deviceType.battery,
				fn: async event => {
					const max = this.inverterInfo.instance.stateCache.get(this.inverterInfo.path+'.battery.maximumChargePower')?.value ?? 2500;
					if (event.value > max) event.value = max;
					if (event.value < 0) event.value = 0;
					return await this._writeRegisters(47244,dataType.numToArray(event.value,dataType.uint32));
				}
			},
			*/
			{
				state: {
					id: 'battery.forcibleChargePower',
					name: 'Forcible charge power',
					type: 'number',
					unit: 'W',
					role: 'level.power',
					desc: 'reg: 47247, len: 2',
				},
				type: deviceType.battery,
				fn: async event => {
					const max = this.inverterInfo.instance.stateCache.get(`${this.inverterInfo.path}.battery.maximumChargePower`)?.value ?? 2500;
					if (event.value > max) {
						event.value = max;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					return await this._writeRegisters(47247, dataType.numToArray(event.value, dataType.uint32));
				},
			},
			{
				state: {
					id: 'battery.forcibleDischargePower',
					name: 'Forcible discharge power',
					type: 'number',
					unit: 'W',
					role: 'level.power',
					desc: 'reg: 47249, len: 2',
				},
				type: deviceType.battery,
				fn: async event => {
					const max = this.inverterInfo.instance.stateCache.get(`${this.inverterInfo.path}.battery.maximumDischargePower`)?.value ?? 2500;
					if (event.value > max) {
						event.value = max;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					return await this._writeRegisters(47249, dataType.numToArray(event.value, dataType.uint32));
				},
			},
			{
				state: { id: 'battery.targetSOC', name: 'Target SOC', type: 'number', unit: '%', role: 'level', desc: 'reg: 47101 , len: 1' },
				type: deviceType.battery,
				fn: async event => {
					if (event.value > 100) {
						event.value = 100;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					const ret = await this._writeRegisters(47101, dataType.numToArray(event.value * 10, dataType.uint16));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			{
				state: {
					id: 'battery.forcedChargingAndDischargingPeriod',
					name: 'Forced charging and discharging period',
					type: 'number',
					unit: '',
					role: 'level',
					desc: 'reg: 47083, len: 1',
				},
				type: deviceType.battery,
				fn: async event => {
					if (event.value > 1440) {
						event.value = 1440;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					return await this._writeRegisters(47083, dataType.numToArray(event.value, dataType.uint16));
				},
			},
			{
				state: {
					id: 'battery.forcibleChargeOrDischargeSettingMode',
					name: 'Forcible charge/discharge setting mode (0: Duration,1: until SOC)',
					type: 'number',
					unit: '',
					role: 'level',
					desc: 'reg: 47246, len: 1',
				},
				type: deviceType.battery,
				fn: async event => {
					if (event.value > 1) {
						event.value = 1;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					return await this._writeRegisters(47246, dataType.numToArray(event.value, dataType.uint16));
				},
			},
			{
				state: {
					id: 'battery.forcibleChargeOrDischarge',
					name: 'Forcible charge/discharge (0: Stop,1: Charge, 2: Discharge)',
					type: 'number',
					unit: '',
					role: 'level',
					desc: 'reg: 47100, len: 1',
				},
				type: deviceType.battery,
				fn: async event => {
					if (event.value > 2) {
						event.value = 2;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					return await this._writeRegisters(47100, dataType.numToArray(event.value, dataType.uint16));
				},
			},
			{
				state: { id: 'battery.backupPowerSOC', name: 'Backup power SOC', type: 'number', unit: '%', role: 'level', desc: 'reg: 47102, len: 1' },
				type: deviceType.battery,
				fn: async event => {
					const model = this.inverterInfo.instance.stateCache.get(`${this.inverterInfo.path}.battery.productModel`)?.value ?? 0;
					if (model === 1) {
						//LG
						if (event.value > 100) {
							event.value = 100;
						}
						if (event.value < 12) {
							event.value = 12;
						}
					} else {
						//LUNA
						if (event.value > 100) {
							event.value = 100;
						}
						if (event.value < 0) {
							event.value = 0;
						}
					}
					const ret = await this._writeRegisters(47102, dataType.numToArray(event.value * 10, dataType.uint16));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			{
				state: {
					id: 'grid.maximumFeedGridPower',
					name: 'Maximum feed grid power',
					type: 'number',
					unit: 'kW',
					role: 'level.power',
					desc: 'reg: 47416, len: 2',
				},
				type: deviceType.gridPowerControl,
				decimals: true,
				fn: async event => {
					const max = 100; //100 kW
					if (event.value > max) {
						event.value = max;
					}
					if (event.value < -1) {
						event.value = -1;
					}

					event.value = Math.round(event.value * 1000) / 1000; // max. 3 Nachkommastellen = 1 W

					const watt = event.value < 0 ? -1 : Math.round(event.value * 1000);
					const ret = await this._writeRegisters(47416, dataType.numToArray(watt, dataType.uint32));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			{
				state: {
					id: 'grid.maximumFeedGridPower_percent',
					name: 'Maximum feed grid power %',
					type: 'number',
					unit: '%',
					role: 'level',
					desc: 'reg: 47418, len: 1',
				},
				type: deviceType.gridPowerControl,
				fn: async event => {
					if (event.value > 100) {
						event.value = 100;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					const ret = await this._writeRegisters(47418, dataType.numToArray(event.value * 10, dataType.int16));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			{
				state: {
					id: 'grid.activePowerControlMode',
					name: '(0: Unlimited (default), 1: DIactive scheduling, 5: Zero power grid connection, 6: Power-limited grid connection (kW), 7: Power-limited grid connection (%))',
					type: 'number',
					unit: '',
					role: 'level',
					desc: 'reg:47415, len:1',
				},
				type: deviceType.gridPowerControl,
				fn: async event => {
					if (event.value > 7) {
						event.value = 7;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					const ret = await this._writeRegisters(47415, dataType.numToArray(event.value, dataType.uint16));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			//power grid scheduling
			{
				state: {
					id: 'grid.scheduling.activePowerPercentageDerating',
					name: '[power grid scheduling] Active Power percentage derating',
					type: 'number',
					unit: '%',
					role: 'level',
					desc: 'reg:40125, len:1',
				},
				type: deviceType.gridPowerControl,
				fn: async event => {
					if (event.value > 100) {
						event.value = 100;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					const ret = await this._writeRegisters(40125, dataType.numToArray(event.value * 10, dataType.uint16));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			{
				state: {
					id: 'grid.scheduling.FixedActivePowerDerated',
					name: '[power grid scheduling] Fixed active power derated',
					type: 'number',
					unit: 'W',
					role: 'level.power',
					desc: 'reg:40126, len:2',
				},
				type: deviceType.gridPowerControl,
				fn: async event => {
					const max = this.inverterInfo.instance.stateCache.get(`${this.inverterInfo.path}.info.ratedPower`)?.value ?? 0;
					//+10%
					if (event.value > max * 1100) {
						event.value = max * 1100;
					}
					if (event.value < 0) {
						event.value = 0;
					}
					const ret = await this._writeRegisters(40126, dataType.numToArray(event.value, dataType.uint32));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			//TOU Charge/Discharge time windows (user-friendly JSON)
			{
				state: {
					id: 'battery.tou.chargeDischargeTimeWindows',
					name: '[Time of Use mode] Charge/discharge time windows',
					type: 'string',
					unit: '',
					role: 'json',
					desc:
						'reg: 47255, len: 43 | JSON array, max 14 segments. ' +
						'Each: {"start":"HH:MM","end":"HH:MM","mode":"charge|discharge","days":["Mon","Tue",...]}. ' +
						'Days: Mon Tue Wed Thu Fri Sat Sun',
				},
				type: deviceType.battery,
				fn: async event => {
					let words;
					try {
						words = touJsonToRegisters(event.value);
					} catch (err) {
						this.log.warn(`${this._name}: TOU time window invalid – ${err.message}`);
						event.refuse = true; //only one warning for the same error
						return false;
					}
					const ret = await this._writeRegisters(47255, words);
					if (ret) {
						this.log.debug(`${this._name}: TOU time windows written (${words[0]} segment(s))`);
					}
					return ret;
				},
			},
			{
				state: {
					id: 'capacityControl.mode',
					name: 'Capacity control mode (0: off, 1: active power limit, 2: apparent power limit)',
					type: 'number',
					unit: '',
					role: 'level',
					desc: 'reg: 47954, len: 1',
				},
				type: deviceType.gridPowerControl,
				plantBattery: true,
				fn: async (event, service) => {
					if (![0, 1, 2].includes(event.value)) event.value = 0;
					if (!(await this._plantChargesFromGrid())) {
						//event.refuse = true;
						if (service.errorCount > 0) {
							this.log.warn(`${this._name}: enable battery.chargeFromGridFunction before capacity control`);
						}
						return false;
					}

					const ret = await this._writeRegisters(47954, dataType.numToArray(event.value, dataType.uint16));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			{
				state: {
					id: 'capacityControl.soc',
					name: 'Capacity control: backup SOC for peak shaving',
					type: 'number',
					unit: '%',
					role: 'level',
					desc: 'reg: 47955, len: 1',
				},
				type: deviceType.gridPowerControl,
				plantBattery: true,
				fn: async (event, service) => {
					if (!(await this._plantChargesFromGrid())) {
						//event.refuse = true;
						if (service.errorCount > 0) {
							this.log.warn(`${this._name}: enable battery.chargeFromGridFunction before capacity control`);
						}
						return false;
					}
					event.value = Math.min(100, Math.max(0, event.value));
					const ret = await this._writeRegisters(47955, dataType.numToArray(event.value * 10, dataType.uint16));
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.${event.id}`, event.value, { type: 'number' });
					}
					return ret;
				},
			},
			{
				state: {
					id: 'capacityControl.periods',
					name: 'Capacity control: peak power periods',
					type: 'string',
					unit: '',
					role: 'json',
					desc: 'reg: 47956, len: 64 | JSON array, max 14 periods, power in kW, every day fully covered',
				},
				type: deviceType.gridPowerControl,
				plantBattery: true,
				fn: async (event, service) => {
					if (!(await this._plantChargesFromGrid())) {
						//event.refuse = true;
						if (service.errorCount > 0) {
							this.log.warn(`${this._name}: enable battery.chargeFromGridFunction before capacity control`);
						}
						return false;
					}
					let words;
					try {
						words = peakJsonToRegisters(event.value);
					} catch (err) {
						this.log.warn(`${this._name}: peak periods invalid - ${err.message}`);
						event.refuse = true;
						return false;
					}
					const ret = await this._writeRegisters(47956, words);
					if (ret) {
						this.inverterInfo.instance.stateCache.set(`${this.inverterInfo.path}.capacityControl.derived.periods`, event.value, { type: 'string' });
					}
					return ret;
				},
			},
		];
	}

	async _init() {
		const emmaAvailable = this.adapter.devices.find(d => d.driverClass == driverClasses.emma);

		if (this.inverterInfo.instance) {
			for (const item of this.serviceFields) {
				if (item?.state) {
					//item.state.id = item.state.id.replace(/\./g, '_'); //replace dots with underscores for state IDs
					if (item.type == deviceType.meter && !this.inverterInfo?.meter) {
						item.state.write = false;
					}
					if (item.type == deviceType.gridPowerControl && !this.inverterInfo?.meter) {
						item.state.write = false;
					}
					if (emmaAvailable && item?.deactiveIfEmmaAvailable) {
						item.state.write = false;
					}

					this._serviceMap.set(item.state.id, item);
				}
			}

			for (const entry of this._serviceMap.values()) {
				const path = `${this.inverterInfo.path}.control.`;

				//create state
				await this._initState(path, entry.state);

				if (entry.state.write !== false) {
					//get previous unacknowledged state
					const state = await this.adapter.getState(path + entry.state.id);
					if (state && state.ack === false) {
						if (this.isButton(entry.state)) {
							if (state.val === true) {
								this.set(entry.state.id, state);
							}
						} else {
							this.set(entry.state.id, state);
						}
					}
				}
			}

			await this._upgrade(); //upgrade old states

			if (this.adapter.settings?.cb.tou && this.inverterInfo.instance.numberBatteryUnits() > 0) {
				const workingMode = await this._readHoldingRegisters(47086, 1);
				if (workingMode && workingMode[0] !== 5) {
					const touStateId = `${this.inverterInfo.path}.control.battery.tou.chargeDischargeTimeWindows`;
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
							if (await this._writeRegisters(47255, words)) {
								this.inverterInfo.instance.addHoldingRegisters(47255, words);
								this.log.info(`${this._name}: The default TOU setting are transferred to the inverter.`);
							}
						} catch (err) {
							this.log.warn(`${this._name}: TOU time window invalid for default setting – ${err.message}`);
						}
					}
				}
			}

			this.adapter.subscribeStates(`${this.inverterInfo.path}.control*`);
			this._initialized = true;
		}

		if (this._initialized) {
			this.log.info(`${this._name}: Service queue initialized`);
		}
	}

	/**
	 * Upgrades deprecated states.
	 * Checks if the old states exist and if so, deletes them and replaces them with the new ones.
	 * @returns {Promise<void>}
	 */
	async _upgrade() {
		if (await tools.existsState(this.adapter, `${this.inverterInfo.path}.control.battery.targetSOC `)) {
			const tSOC = await this.adapter.getState(`${this.inverterInfo.path}.control.battery.targetSOC `);
			await tools.deleteState(this.adapter, `${this.inverterInfo.path}.control.battery.targetSOC `);
			if (tSOC && tSOC?.val !== null) {
				await this.adapter.setState(`${this.inverterInfo.path}.control.battery.targetSOC`, { val: tSOC.val, ack: tSOC.ack });
				if (tSOC?.ack === false) {
					this.set('battery.targetSOC', tSOC);
				}
			}
		}

		if (await tools.existsState(this.adapter, `${this.inverterInfo.path}.control.battery.maximumChargePower`)) {
			await tools.deleteState(this.adapter, `${this.inverterInfo.path}.control.battery.maximumChargePower`);
		}
		if (await tools.existsState(this.adapter, `${this.inverterInfo.path}.control.battery.maximumDischargePower`)) {
			await tools.deleteState(this.adapter, `${this.inverterInfo.path}.control.battery.maximumDischargePower`);
		}
	}

	isButton(state) {
		return state.role == 'button' && state.read === false && state.type === 'boolean';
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
				const event = this._eventMap.get(id);
				// buttons are idempotent.
				// a button pressed again while its function is still running is ignored (wakeUp takes up a a few minutes)
				if (event?.promise && this.isButton(service.state)) {
					this.log.debug(`${this._name}: ${id} is already running, request ignored`);
					return;
				}
				this.log.info(`${this._name}: Event - state: ${this.inverterInfo.path}.control.${id} changed: ${state.val} ack: ${state.ack}`);
				service.errorCount = 0;
				if (event) {
					event.value = state.val;
					event.ack = false;
					event.rev = (event.rev ?? 0) + 1;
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
		//if (!this.inverterInfo.instance.modbusAllowed) return;
		this._modbusClient = modbusClient;

		if (this._initialized) {
			let count = 0;
			for (const event of this._eventMap.values()) {
				if (event.ack) {
					//this._eventMap.delete(event.id);
					continue;
				} //allready done

				const service = this._serviceMap.get(event.id);
				if (!service.errorCount) {
					service.errorCount = 0;
				}
				if (event.value !== null && service.fn) {
					// plant wide services: written to the inverter with the meter, the batteries can be anywhere
					if (service.plantBattery && this._batteryInverters().length === 0) {
						this.log.warn(`${this._name}: Event is discarded because there is no battery in the plant.`);
						this._eventMap.delete(event.id);
						continue;
					}

					//check if battery is present and running
					if (service.type == deviceType.battery) {
						if (this.inverterInfo.instance.numberBatteryUnits() === 0) {
							this.log.warn(`${this._name}: Event is discarded because no battery has been detected. `);
							if (!this.adapter.isReady) {
								this.log.warn(
									`${this._name}: The Adapter is not ready! Please check the value in the state sun2000.x.info.JSONhealth and the Log output.`,
								);
							}
							this._eventMap.delete(event.id); //forget the event
							continue;
						}
						/*
						const BatStatus = this.inverterInfo.instance.stateCache.get(`${this.inverterInfo.path}.battery.runningStatus`)?.value ?? -1;
						if (BatStatus !== 2 && BatStatus !== 1 && BatStatus !== -1) {
							this.log.warn(
								`${this._name}: Event is discarded because battery is not running. State: ${this.inverterInfo.path}.battery.runningStatus = ${BatStatus}. `,
							);
							this._eventMap.delete(event.id); //forget the event
							continue;
						}
						*/
					}
					if (service.state.type === 'number') {
						if (!this.isNumber(event, service.decimals !== true)) {
							this.log.warn(
								`${this._name}: Event is discarded because the value ${event.value} is not a number. State: ${this.inverterInfo.path}.control.${event.id}`,
							);
							this._eventMap.delete(event.id); //forget the event
							continue;
						}
					}
					if (this.isButton(service.state)) {
						if (event.value !== true) {
							//switch bounce
							this.log.debug(
								`${this._name}: Event is discarded because the value ${event.value} is not true. State: ${this.inverterInfo.path}.control.${event.id}`,
							);
							this._eventMap.delete(event.id); //forget the event
							continue;
						}
					}
					//In-Flight Caching
					if (!event.promise) {
						const eventCopy = { ...event }; //create a copy of the event to avoid race conditions
						count++;
						event.promise = service.fn(eventCopy, service);
						event.promise
							.then(ok => {
								if (!ok) {
									throw new Error('could not be executed');
								}
								service.errorCount = 0;
								if (this.isButton(service.state)) {
									eventCopy.value = false;
								}
								return this.adapter.setState(`${this.inverterInfo.path}.control.${eventCopy.id}`, { val: eventCopy.value, ack: true });
							})
							.then(() => {
								eventCopy.rev === event.rev && this._eventMap.delete(eventCopy.id);
								this.log.info(`${this._name}: write state ${this.inverterInfo.path}.control.${eventCopy.id} : ${eventCopy.value} ack: true`);
							})
							.catch(async err => {
								service.errorCount++;
								if (eventCopy.refuse || service.errorCount > (service.retries ?? 1)) {
									//Button request reset
									if (this.isButton(service.state)) {
										try {
											await this.adapter.setState(`${this.inverterInfo.path}.control.${eventCopy.id}`, { val: false, ack: false });
										} catch {
											this.log.warn(`${this._name}: Can not write state ${this.inverterInfo.path}.control.${eventCopy.id}`);
										}
									}
									eventCopy.rev === event.rev && this._eventMap.delete(eventCopy.id); //forget it
									this.log.warn(
										`${this._name}: Event is discarded because it could not be processed. ${this.inverterInfo.path}.control.${eventCopy.id} - Error: ${err?.message ?? err}`,
									);
								}
							})
							.finally(() => {
								event.promise = null;
							});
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

	_batteryInverters() {
		return this.adapter.devices.filter(d => d.driverClass === driverClasses.inverter && d.instance?.numberBatteryUnits?.() > 0);
	}
	/*
	async _plantChargesFromGrid() {
		const values = this._batteryInverters().map(d => d.instance.stateCache.get(`${d.path}.battery.chargeFromGridFunction`)?.value);
		return values.includes(1) || values.every(v => v === undefined);
	}
	*/

	// true if any inverter with battery has "charge from grid" enabled, or if none could be read
	async _plantChargesFromGrid() {
		let readable = false;
		for (const device of this._batteryInverters()) {
			const chargeFromGrid = device.instance?.stateCache.get(`${device.path}.battery.chargeFromGridFunction`)?.value;
			if (chargeFromGrid === 1) return 1;
			if (chargeFromGrid !== undefined) {
				readable = true;
			}
		}

		return !readable;
	}

	/**
	 * Wakes up the inverter and its battery from standby/sleep mode by writing the reset register 40205.
	 * Newer firmware versions no longer wake up the system when chargeFromGrid is set.
	 * With a battery its runningStatus (reg 37762) is checked, without a battery the inverter deviceStatus (reg 32089).
	 * In shutdown mode (e.g. grid failure or manual shutdown) nothing is done.
	 * After the reset the status is checked every 30 s (max. 6 minutes).
	 * Test version: usable with all integrations, but only verified with the Smart Dongle.
	 *
	 * @returns {Promise<boolean>} true if the system is awake (already before or after the reset)
	 */
	async _wakeUpInverterIfNeeded() {
		// The reset (40205) only makes sense with the Smart Dongle (integration 0)
		const instance = this.inverterInfo.instance;
		if (!instance) {
			this.log.warn(`${this._name}: wake-up skipped, inverter instance is not available`);
			return false;
		}

		const POLL_MS = 30000;
		const MAX_WAIT_MS = 6 * 60 * 1000; // wait max. 6 minutes for the inverter to wake up
		const COOLDOWN_MS = 30 * 60 * 1000; // never reset more often than every 30 minutes

		const probe = instance.numberBatteryUnits() > 0 ? WAKE_PROBES.battery : WAKE_PROBES.inverter;

		const before = await this._readStatus(probe, false);
		if (before === undefined) {
			this.log.warn(`${this._name}: wake-up skipped, ${probe.label} status could not be read`);
			return false;
		}

		// If a battery is present, check the inverter status as well to avoid waking up the battery if the inverter is in shutdown mode
		const inverterStatus = instance.numberBatteryUnits() > 0 ? await this._readStatus(WAKE_PROBES.inverter, false) : before;
		if (inverterStatus === undefined) {
			this.log.warn(`${this._name}: wake-up skipped, ${WAKE_PROBES.inverter.label} status could not be read`);
			return false;
		}
		//do not wake up if the inverter is in shutdown mode (e.g. due to grid failure)
		if (WAKE_PROBES.inverter.isShutdown(inverterStatus)) {
			this.log.warn(`${this._name}: wake-up skipped, inverter is in shutdown mode ${WAKE_PROBES.inverter.describe(inverterStatus)}`);
			return false;
		}

		if (probe.isAwake(before)) {
			this.log.info(
				`${this._name}: wake-up skipped, ${WAKE_PROBES.inverter.label} is already awake ${WAKE_PROBES.inverter.describe(inverterStatus)} and ${probe.label} is ${probe.describe(before)}`,
			);
			return true; // already awake
		}

		const start = Date.now();
		if (start - this._lastWakeUpTry < COOLDOWN_MS) {
			this.log.info(`${this._name}: wake-up skipped, last reset was less than ${COOLDOWN_MS / 60000} minutes ago`);
			return false;
		}
		this._lastWakeUpTry = start;

		const beforeName = probe.describe(before);
		this.log.info(`${this._name}: ${probe.label} is in status ${beforeName} - sending reset (reg 40205) to wake it up`);
		if (!(await this._writeRegisters(40205, [0]))) {
			this._lastWakeUpTry = 0; // the reset was not sent, allow a new attempt
			this.log.warn(`${this._name}: wake-up failed, the reset could not be written`);
			return false;
		}

		let last;
		for (let waited = POLL_MS; waited <= MAX_WAIT_MS; waited += POLL_MS) {
			await new Promise(resolve => this.adapter.setTimeout(resolve, POLL_MS));
			const status = await this._readStatus(probe, false); // undefined while the dongle is still restarting
			if (status === undefined) {
				this.log.debug(`${this._name}: wake-up check after ${waited / 1000} s - device not reachable yet`);
				continue;
			}
			last = status;
			if (probe.isAwake(status)) {
				this.log.info(
					`${this._name}: wake-up successful - ${probe.label} status changed from ${beforeName} to ${probe.describe(status)} after ${waited / 1000} s`,
				);
				return true;
			}
			this.log.info(`${this._name}: wake-up check after ${waited / 1000} s - ${probe.label} status ${probe.describe(status)}`);
		}

		const waitedSec = MAX_WAIT_MS / 1000;
		if (last === undefined) {
			this.log.warn(`${this._name}: after the reset the device was not reachable within ${waitedSec} s`);
		} else if (last !== before) {
			this.log.info(`${this._name}: ${probe.label} status changed from ${beforeName} to ${probe.describe(last)}, but is not awake after ${waitedSec} s`);
		} else {
			this.log.warn(`${this._name}: wake-up had no effect - ${probe.label} status is still ${beforeName} ${waitedSec} s after the reset`);
		}
		return false;
	}

	/**
	 * Reads a single status register directly from the device.
	 *
	 * @param {object} probe the probe object containing address and cache value
	 * @param {boolean} checkCache whether to check the cache if the register value is undefined
	 * @returns {Promise<number|undefined>} the register value, undefined on error
	 */
	async _readStatus(probe, checkCache = true) {
		const data = await this._readHoldingRegisters(probe?.address, 1);
		if (data === undefined && checkCache) {
			return probe?.cacheValue(this);
		}
		return data ? data[0] : undefined;
	}

	async _writeRegisters(address, data) {
		try {
			this.log.debug(`Try to write data to id/address/length ${this.inverterInfo.instance.modbusId}/${address}/${data.length}`);
			await this._modbusClient.writeRegisters(this.inverterInfo.instance.modbusId, address, data);
			this.inverterInfo.instance.addHoldingRegisters(address, data);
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

	//state
	async _initState(path, state) {
		await this.adapter.extendObject(path + state.id, {
			type: 'state',
			common: {
				name: state.name,
				type: state.type,
				role: state.role,
				unit: state.unit,
				desc: state.desc,
				read: state.read ?? true,
				write: state.write ?? true,
			},
			native: {},
		});
	}
}

module.exports = ServiceQueueMap;
