'use strict';

const DEFAULT_MAX_STALE_LAG_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_ALERT_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes
const DEFAULT_SPIKE_MULTIPLIER = 2.5;
const MIN_BASELINE_SAMPLES = 3;
const POWER_DROP_PREVIOUS_MIN_WATTS = 500;

function createDomainError(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function createDefaultSensors() {
  return [
    { sensorId: 'hvac-main-01', location: 'Floor 1 HVAC', maxWatts: 5000 },
    { sensorId: 'ev-charger-02', location: 'Garage Bay A', maxWatts: 7200 },
    { sensorId: 'server-rack-03', location: 'Utility Closet', maxWatts: 2400 }
  ];
}

class EnergyMonitorService {
  constructor(options = {}) {
    this.maxStaleLagMs = options.maxStaleLagMs ?? DEFAULT_MAX_STALE_LAG_MS;
    this.alertCooldownMs = options.alertCooldownMs ?? DEFAULT_ALERT_COOLDOWN_MS;
    this.spikeMultiplier = options.spikeMultiplier ?? DEFAULT_SPIKE_MULTIPLIER;
    // Fault-injection switch strictly for demonstrating a failing test case
    this.simulateBoundaryBug = Boolean(options.simulateBoundaryBug);

    this.sensors = new Map();
    const seedSensors = options.sensors || createDefaultSensors();
    for (const sensor of seedSensors) {
      this.sensors.set(sensor.sensorId, {
        ...sensor,
        readings: [],
        seenTimestamps: new Set(),
        latestTimestampMs: null,
        totalEnergyWh: 0,
        lastAlertByType: new Map()
      });
    }

    this.alerts = [];
    this.alertSeq = 0;
  }

  ingestReading({ sensorId, watts, durationMinutes = 5, timestampIso }) {
    const sensor = this.sensors.get(sensorId);
    if (!sensor) {
      throw createDomainError(
        'SENSOR_NOT_FOUND',
        `IoT sensor '${sensorId}' is not registered in the energy dashboard.`,
        404
      );
    }

    if (typeof watts !== 'number' || !Number.isFinite(watts) || watts < 0) {
      throw createDomainError(
        'INVALID_READING',
        "Sensor reading 'watts' must be a finite number >= 0.",
        400
      );
    }

    if (typeof durationMinutes !== 'number' || !Number.isFinite(durationMinutes) || durationMinutes <= 0) {
      throw createDomainError(
        'INVALID_DURATION',
        "'durationMinutes' must be a positive finite number.",
        400
      );
    }

    const timestampMs = Date.parse(timestampIso);
    if (typeof timestampIso !== 'string' || Number.isNaN(timestampMs)) {
      throw createDomainError(
        'INVALID_TIMESTAMP',
        "'timestampIso' must be a valid ISO-8601 timestamp.",
        400
      );
    }

    // Edge Case 2A: Idempotent deduplication for retried MQTT/cellular telemetry
    const normalizedIso = new Date(timestampMs).toISOString();
    if (sensor.seenTimestamps.has(normalizedIso)) {
      return {
        status: 'DUPLICATE_IGNORED',
        duplicate: true,
        sensorId,
        timestampIso: normalizedIso,
        totalEnergyWh: sensor.totalEnergyWh,
        alert: null,
        alertSuppressed: false
      };
    }

    // Edge Case 2B: Reject stale out-of-order packets older than freshness window
    if (
      sensor.latestTimestampMs !== null &&
      sensor.latestTimestampMs - timestampMs > this.maxStaleLagMs
    ) {
      throw createDomainError(
        'STALE_TELEMETRY_DROPPED',
        `Reading timestamp '${normalizedIso}' is older than the ${this.maxStaleLagMs / 60000}-minute freshness window.`,
        409
      );
    }

    // Compute rolling baseline BEFORE appending current reading
    const recentReadings = sensor.readings.slice(-5);
    const rollingAvgWatts =
      recentReadings.length >= MIN_BASELINE_SAMPLES
        ? recentReadings.reduce((sum, r) => sum + r.watts, 0) / recentReadings.length
        : null;
    const previousReading =
      sensor.readings.length > 0 ? sensor.readings[sensor.readings.length - 1] : null;

    // Evaluate anomaly rules
    let candidateAlert = null;

    // Edge Case 1: Strict upper-bound overload check (`watts > maxWatts`, NOT `>=`)
    const isOverload = this.simulateBoundaryBug
      ? watts >= sensor.maxWatts
      : watts > sensor.maxWatts;

    if (isOverload) {
      candidateAlert = {
        type: 'CRITICAL_OVERLOAD',
        severity: 'CRITICAL',
        reason: `Load ${watts}W exceeded circuit limit of ${sensor.maxWatts}W`
      };
    } else if (
      watts === 0 &&
      previousReading &&
      previousReading.watts >= POWER_DROP_PREVIOUS_MIN_WATTS
    ) {
      // Edge Case 3A: Sudden drop from active load to 0W indicates breaker trip / sensor outage
      candidateAlert = {
        type: 'POWER_DROP_OUTAGE',
        severity: 'WARNING',
        reason: `Sudden drop from ${previousReading.watts}W to 0W detected`
      };
    } else if (
      rollingAvgWatts !== null &&
      rollingAvgWatts > 0 &&
      watts >= rollingAvgWatts * this.spikeMultiplier
    ) {
      candidateAlert = {
        type: 'SPIKE_ANOMALY',
        severity: 'WARNING',
        reason: `Load ${watts}W is >= ${this.spikeMultiplier}x rolling baseline (${rollingAvgWatts.toFixed(1)}W)`
      };
    }

    // Persist reading and accumulate energy (Wh = Watts * hours)
    const energyWh = Number(((watts * durationMinutes) / 60).toFixed(2));
    const reading = {
      sensorId,
      watts,
      durationMinutes,
      energyWh,
      timestampIso: normalizedIso
    };

    sensor.readings.push(reading);
    sensor.seenTimestamps.add(normalizedIso);
    sensor.totalEnergyWh = Number((sensor.totalEnergyWh + energyWh).toFixed(2));
    if (sensor.latestTimestampMs === null || timestampMs > sensor.latestTimestampMs) {
      sensor.latestTimestampMs = timestampMs;
    }

    // Edge Case 3B: Per-sensor alert cooldown prevents alert storms
    let dispatchedAlert = null;
    let alertSuppressed = false;
    let suppressionReason = null;

    if (candidateAlert) {
      const lastFiredMs = sensor.lastAlertByType.get(candidateAlert.type);
      if (lastFiredMs !== undefined && timestampMs - lastFiredMs < this.alertCooldownMs) {
        alertSuppressed = true;
        suppressionReason = 'COOLDOWN_ACTIVE';
      } else {
        this.alertSeq += 1;
        dispatchedAlert = {
          alertId: `alt-${this.alertSeq}`,
          sensorId,
          location: sensor.location,
          type: candidateAlert.type,
          severity: candidateAlert.severity,
          watts,
          reason: candidateAlert.reason,
          triggeredAtIso: normalizedIso
        };
        this.alerts.push(dispatchedAlert);
        sensor.lastAlertByType.set(candidateAlert.type, timestampMs);
      }
    }

    return {
      status: 'RECORDED',
      duplicate: false,
      reading,
      totalEnergyWh: sensor.totalEnergyWh,
      alert: dispatchedAlert,
      alertSuppressed,
      suppressionReason
    };
  }

  getDashboardSummary() {
    const sensorSummaries = [];
    let fleetTotalEnergyWh = 0;

    for (const sensor of this.sensors.values()) {
      const latest =
        sensor.readings.length > 0 ? sensor.readings[sensor.readings.length - 1] : null;
      fleetTotalEnergyWh = Number((fleetTotalEnergyWh + sensor.totalEnergyWh).toFixed(2));
      sensorSummaries.push({
        sensorId: sensor.sensorId,
        location: sensor.location,
        maxWatts: sensor.maxWatts,
        readingCount: sensor.readings.length,
        latestWatts: latest ? latest.watts : null,
        totalEnergyWh: sensor.totalEnergyWh
      });
    }

    return {
      fleetTotalEnergyWh,
      activeAlertCount: this.alerts.length,
      sensors: sensorSummaries,
      recentAlerts: [...this.alerts]
    };
  }
}

module.exports = {
  EnergyMonitorService,
  DEFAULT_MAX_STALE_LAG_MS,
  DEFAULT_ALERT_COOLDOWN_MS,
  DEFAULT_SPIKE_MULTIPLIER
};
