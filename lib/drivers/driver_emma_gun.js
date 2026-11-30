'use strict';

const { driverClasses, dataRefreshRate, dataType } = require(`${__dirname}/../types.js`);
const DriverBase = require(`${__dirname}/driver_base.js`);
const { ChargerServiceQueue, GUN_CONTROLS } = require(`${__dirname}/../controls/charger_service_queue.js`);

/**
 * Register field helper - all SmartAcGun values are 32 bit (2 registers).
 * Definitions follow huawei-solar-lib (SMART_AC_GUN_REGISTERS, PR #42).
 * @param id
 * @param name
 * @param reg
 * @param o
 */
function u32(id, name, reg, o = {}) {
	return {
		state: {
			id,
			name,
			type: 'number',
			unit: o.unit ?? '',
			role: o.role ?? 'value',
			desc: `reg:${reg}, len:2${o.desc ? `, ${o.desc}` : ''}`,
		},
		register: { reg, type: o.type ?? dataType.uint32, ...(o.gain ? { gain: o.gain } : {}) },
	};
}

/**
 * Modbus exception 2 (illegal address) = register block not supported by this firmware:
 * no warning, try again only after the refresh interval.
 * @param device
 */
function unsupportedOk(device) {
	return (err, reg) => {
		//modbus Error 2 - illegal address
		if (err.modbusCode === 2) {
			reg.lastread = device._newNowTime(); //try it once
			return true; // handled
		}
	};
}

/**
 * SmartAcGun = the charging connector of an SCharger. It is its own Modbus device
 * (own unit id, parent = the SCharger, attribute 9 of the EMMA device list).
 * The registers 31xxx / 41xxx are NOT readable on the charger's unit.
 */
class EmmaGun extends DriverBase {
	constructor(stateInstance, device, options) {
		super(stateInstance, device, {
			name: 'emmaGun',
			driverClass: driverClasses.emmaGun,
			...options,
		});

		this.control = new ChargerServiceQueue(this.adapter, this.deviceInfo, 'gun control', GUN_CONTROLS);

		const newFields = [
			{
				address: 31000,
				length: 6,
				info: 'SmartAcGun info',
				states: [
					u32('gunNumber', 'Gun number', 31000),
					u32('gunType', 'Gun type', 31002),
					u32('ratedPower', 'Rated power', 31004, { unit: 'kW', role: 'value.power', gain: 10 }),
				],
			},
			{
				address: 31006,
				length: 22,
				info: 'SmartAcGun telemetry',
				refresh: dataRefreshRate.high,
				states: [
					u32('workStatus', 'Work status', 31006),
					u32('outputRelayStatus', 'Output relay status', 31008),
					u32('temperature', 'Gun temperature', 31010, { unit: '°C', role: 'value.temperature', gain: 10, type: dataType.int32 }),
					u32('voltageL1', 'Phase A voltage', 31012, { unit: 'V', role: 'value.voltage', gain: 10 }),
					u32('voltageL2', 'Phase B voltage', 31014, { unit: 'V', role: 'value.voltage', gain: 10 }),
					u32('voltageL3', 'Phase C voltage', 31016, { unit: 'V', role: 'value.voltage', gain: 10 }),
					u32('currentL1', 'Phase A current', 31018, { unit: 'A', role: 'value.current', gain: 10 }),
					u32('currentL2', 'Phase B current', 31020, { unit: 'A', role: 'value.current', gain: 10 }),
					u32('currentL3', 'Phase C current', 31022, { unit: 'A', role: 'value.current', gain: 10 }),
					u32('outputPower', 'Output power', 31024, { unit: 'kW', role: 'value.power', gain: 10, desc: 'real-time charging power' }),
					u32('totalEnergyCharged', 'Total energy charged', 31026, { unit: 'kWh', role: 'value.power.consumption', gain: 1000 }),
				],
			},
			{
				address: 31028,
				length: 14,
				info: 'SmartAcGun status',
				refresh: dataRefreshRate.medium,
				readErrorHook: unsupportedOk(this),
				states: [
					u32('pwmDutyCycle', 'PWM duty cycle', 31028, { unit: '%' }),
					u32('lockStatus', 'Gun lock status', 31030),
					u32('cableMaxCurrent', 'Cable max. current', 31032, { unit: 'A', role: 'value.current' }),
					u32('reportedWorkMode', 'Reported work mode', 31034),
					u32('plannedDepartureTime', 'Planned departure time', 31036, { desc: 'raw timestamp, 0 = not set' }),
					u32('targetChargedEnergy', 'Target charged energy', 31038, { unit: 'kWh', role: 'value.power.consumption', gain: 10 }),
					u32('chargingMethod', 'Charging method', 31040),
				],
			},
			{
				address: 41000,
				length: 22,
				info: 'SmartAcGun settings',
				refresh: dataRefreshRate.low,
				readErrorHook: unsupportedOk(this),
				states: [
					u32('workMode', 'Gun work mode', 41000),
					u32('maxCurrent', 'Gun max. current', 41002, { unit: 'A', role: 'value.current', gain: 10 }),
					u32('singleThreePhaseSwitch', 'Single/three phase switching', 41004),
					u32('lockControlMode', 'Gun lock control mode', 41006),
					u32('maxPowerFromGrid', 'Max. power from grid', 41008, { unit: 'kW', role: 'value.power', gain: 10 }),
					u32('surplusPowerStartThreshold', 'Surplus power start threshold', 41010, { unit: 'kW', role: 'value.power', gain: 10 }),
					u32('lockPresent', 'Gun lock present', 41012),
					u32('meterDeratingChargeCurrent', 'Meter derating charge current', 41014, { unit: 'A', role: 'value.current' }),
					u32('minStartPower', 'Min. start power', 41016, { unit: 'kW', role: 'value.power', gain: 10 }),
					u32('electricityPriority', 'Electricity priority', 41018),
					u32('dynamicPowerControl', 'Dynamic power control', 41020),
				],
			},
		];

		this.registerFields.push.apply(this.registerFields, newFields);
	}
}

module.exports = EmmaGun;
