import { SimulationManager } from '../classes/SimulationManager';
import { CostModel } from '../classes/CostModel';
import { CBSPlanner } from '../classes/CBSPlanner';
import { withSeed } from '../utils/Random';
import { BenchmarkPlan, ScenarioSpec } from './scenarios';
import { MissionMetrics, computeMissionMetrics } from './metrics';

/** One algorithm on one scenario: identifiers, success flag, runtime and mission metrics. */
export interface RunRecord extends Partial<MissionMetrics> {
  scale: string;
  gridSize: number;
  pallets: number;
  forklifts: number;
  drones: number;
  allocationMode: string;
  completionMode: string;
  chargingSites: number;
  stationPlacement: string;
  /** Sites the coverage placement needs for every pallet to be affordable from some charger (coverage placement only). */
  minChargingSites?: number;
  /** Flight ceiling (highest cell y a drone may use). */
  maxAltitude: number;
  /** Maximum pallets per rack column. */
  rackLevels: number;
  /** Cluster radius and maximum cluster size (used by the Cluster allocation only). */
  clusterRadius: number;
  maxClusterSize: number;
  /** % of capacity per tick; Infinity = instant. */
  chargeRate: number;
  drainMultiplier: number;
  repetition: number;
  seed: number;
  algorithm: string;
  ok: boolean;
  error?: string;
  planningMs: number;
  cbsNodesExpanded?: number;
  cbsFallbacks?: number;
  /** CBS legs planned for two or more drones, and those whose root node had a conflict. */
  cbsJointLegs?: number;
  cbsConflictLegs?: number;
  /** Planning cycles with at least one due drone, legs planned, and time in the path planner (ms). */
  planningCycles?: number;
  plannedLegs?: number;
  planLegMs?: number;
  /** Failed plans of legs to a charging station, summed over drones (each one is a hover and a retry). */
  stationLegFailures?: number;
  /** Recharge jobs given up after repeated failed plans, the drone charging on its dock instead. */
  stationFallbacks?: number;
}

/** Runs `fn` with console output suppressed (the engine logs every allocation). */
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const { log, info, warn } = console;
  console.log = console.info = console.warn = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, { log, info, warn });
  }
}

/** Builds the scenario's world and swarm from its seed. */
async function buildScenario(spec: ScenarioSpec, plan: BenchmarkPlan): Promise<SimulationManager> {
  return withSeed(spec.seed, () => {
    const { gridSize, pallets, forklifts } = spec.scale;
    const manager = new SimulationManager(gridSize, spec.drones);
    const coverage = plan.stationPlacement === 'coverage' ? { capacity: plan.batteryCapacity, drainMultiplier: plan.drainMultiplier } : undefined;
    manager.generateWorld('Warehouse', gridSize, spec.chargingSites - 1, true, spec.drones, pallets, forklifts, 'mixed', spec.rackLevels, coverage);
    manager.initializeAgents(spec.drones, plan.batteryCapacity, true, gridSize);
    // Heterogeneous fleet: alternate the sensors, so every pallet type has drones (no random draw)
    if (plan.sensorSplit) manager.swarm.drones.forEach((drone, i) => { drone.payload = [i % 2 === 0 ? 'camera' : 'rfid']; });
    return manager;
  });
}

/**
 * Runs every algorithm of the plan on the same scenario. Each run re-seeds the random source with
 * the scenario seed, so in-run randomness (e.g. cluster seeding) is identical across algorithms.
 */
export async function runScenario(spec: ScenarioSpec, plan: BenchmarkPlan): Promise<RunRecord[]> {
  const manager = await quietly(() => buildScenario(spec, plan));
  const records: RunRecord[] = [];

  for (const algorithm of plan.algorithms) {
    const strategy = manager.getStrategy(algorithm);
    const cbs = strategy instanceof CBSPlanner ? strategy : null;
    cbs?.resetStats();

    const base: RunRecord = {
      scale: spec.scale.label,
      gridSize: spec.scale.gridSize,
      pallets: manager.world.pallets.length,
      forklifts: manager.world.forklifts.length,
      drones: spec.drones,
      allocationMode: spec.allocationMode,
      completionMode: spec.completionMode,
      chargingSites: spec.chargingSites,
      stationPlacement: plan.stationPlacement,
      ...(manager.world.minChargingSites !== null ? { minChargingSites: manager.world.minChargingSites } : {}),
      maxAltitude: spec.maxAltitude,
      rackLevels: spec.rackLevels,
      clusterRadius: spec.clusterRadius,
      maxClusterSize: spec.maxClusterSize,
      chargeRate: plan.chargeRate,
      drainMultiplier: plan.drainMultiplier,
      repetition: spec.repetition,
      seed: spec.seed,
      algorithm,
      ok: false,
      planningMs: 0,
    };

    const started = performance.now();
    CostModel.energyCheck = plan.energyCheck;
    CostModel.rechargeThreshold = plan.rechargeThreshold === null ? null : plan.rechargeThreshold / 100;
    try {
      const result = await quietly(() => withSeed(spec.seed, () => manager.runPathfinding(
        algorithm,
        plan.roundTrip,
        plan.missionsPerDrone,
        spec.maxAltitude,
        plan.batteryEnabled,
        spec.allocationMode,
        spec.clusterRadius,
        spec.maxClusterSize,
        spec.completionMode,
        plan.chargeRate,
        plan.drainMultiplier
      )));
      records.push({
        ...base,
        ok: true,
        planningMs: performance.now() - started,
        ...computeMissionMetrics(result.agents, result.incidents, result.maxTicks, manager.world.pallets.length, manager.world.chargeStations, manager.world.pallets),
        stationLegFailures: result.agents.reduce((n, d) => n + d.stationLegFailures, 0),
        stationFallbacks: result.agents.reduce((n, d) => n + d.stationFallbacks, 0),
        ...manager.lastRunStats,
        ...(cbs ? { cbsNodesExpanded: cbs.getStats().nodesExpanded, cbsFallbacks: cbs.getStats().fallbacks, cbsJointLegs: cbs.getStats().jointLegs, cbsConflictLegs: cbs.getStats().conflictLegs } : {}),
      });
    } catch (e: any) {
      records.push({ ...base, planningMs: performance.now() - started, error: e?.message ?? String(e) });
    } finally {
      CostModel.energyCheck = true;
      CostModel.rechargeThreshold = null;
    }
  }
  return records;
}
