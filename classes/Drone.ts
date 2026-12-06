
import { Agent, Position3D, MissionState } from '../types';
import { MissionController } from './MissionController';
import { World } from './World';
import { random } from '../utils/Random';
import { INSTANT_CHARGE_RATE, DEFAULT_DRAIN_MULTIPLIER } from '../SimulationConfig';
import { BatteryModel, ChargerKind } from './BatteryModel';

/** One stay on a charger during which the battery filled up (ticks inclusive). */
export interface ChargingSession {
    charger: ChargerKind;
    position: Position3D;
    startTick: number;
    endTick: number;
    batteryFrom: number;
    batteryTo: number;
}

export class Drone implements Agent {
    // drone properties
    id: string;
    name: string;
    start: Position3D;
    goal: Position3D;
    color: string;
    path: Position3D[];
    status: 'IDLE' | 'FLYING' | 'CHARGING' | 'STRANDED';
    deliveryTimes?: number[];
    scanTimes?: number[];       // ticks at which pallet scans were completed
    battery: number;
    maxBattery: number;
    payload: string[];
    destructionTime?: number;
    missionState?: MissionState;
    currentPalletId?: string;   // ID of pallet currently being inspected
    currentScanType?: string;   // 'camera' | 'rfid'
    scanLog: { tick: number; palletId: string }[];  // history of completed scans
    assignedTasksLog: { startTick: number; endTick: number; palletId: string; position: Position3D; type: string; priority: number }[];
    /** First target chosen by initializeScenario; every re-plan restarts from it. */
    initialAssignment: { goal: Position3D; palletId?: string; scanType?: string } | null = null;
    legFailures: number = 0;        // consecutive failed plan attempts for the current leg
    lastLegFailed: boolean = false; // set by the planner when the latest planLeg found no path
    /** Failed plans of a leg to a charging station (each one costs a hover and a retry), over the mission. */
    stationLegFailures: number = 0;
    /** Recharge jobs given up after MAX_LEG_RETRIES failed plans (the drone then charges on its dock). */
    stationFallbacks: number = 0;
    /** Battery gained per waiting tick on a charger, in % of capacity (Infinity = instant full charge). */
    chargeRatePercent: number = INSTANT_CHARGE_RATE;
    /** Scales battery consumption per move and per hover tick (1 = nominal β_fly / β_hover). */
    drainMultiplier: number = DEFAULT_DRAIN_MULTIPLIER;

    public mission: MissionController;

    constructor(id: string, name: string, color: string, maxBattery: number = 50) {
        this.id = id;
        this.name = name;
        this.color = color;
        this.start = { x: 0, y: 0, z: 0 };
        this.goal = { x: 0, y: 0, z: 0 };
        this.path = [];
        this.status = 'IDLE';
        this.deliveryTimes = [];
        this.scanTimes = [];
        this.scanLog = [];
        this.assignedTasksLog = [];
        this.battery = maxBattery;
        this.maxBattery = maxBattery;
        this.payload = ['camera', 'rfid'];
        this.mission = new MissionController({ x: 0, y: 0, z: 0 });
    }

    clone(): Drone {
        const d = new Drone(this.id, this.name, this.color, this.maxBattery);
        d.start = { ...this.start };

        // Sync the visual goal marker to the current active mission leg
        const activeTarget = this.mission.getNextTarget();
        d.goal = activeTarget ? { ...activeTarget } : { ...this.goal };

        d.path = this.path.map(p => ({ ...p }));
        d.status = this.status;
        d.battery = this.battery;
        d.payload = [...this.payload];
        d.deliveryTimes = this.deliveryTimes ? [...this.deliveryTimes] : [];
        d.scanTimes = this.scanTimes ? [...this.scanTimes] : [];
        d.scanLog = this.scanLog ? [...this.scanLog] : [];
        d.assignedTasksLog = this.assignedTasksLog ? this.assignedTasksLog.map(t => ({ ...t })) : [];
        d.destructionTime = this.destructionTime;
        d.chargeRatePercent = this.chargeRatePercent;
        d.drainMultiplier = this.drainMultiplier;
        d.currentPalletId = this.mission.currentPalletId || undefined;
        d.currentScanType = this.mission.currentScanType || undefined;
        // We don't deep clone mission controller state for React rendering, 
        // but we copy the basic props if needed for UI logic
        d.missionState = this.mission.state;
        // Needed by calculateStateAt: waiting on the dock recharges the battery
        d.mission.warehouseLocation = { ...this.mission.warehouseLocation };
        return d;
    }

    /**
     * Restores the scenario's first target. A finished run leaves `goal` on the dock and no pallet,
     * so re-planning (e.g. after switching strategy) would otherwise waste the first mission and
     * compare strategies on different scenarios.
     */
    restoreInitialAssignment() {
        if (!this.initialAssignment) return;
        this.goal = { ...this.initialAssignment.goal };
        this.currentPalletId = this.initialAssignment.palletId;
        this.currentScanType = this.initialAssignment.scanType;
    }

    setMissionConfig(start: Position3D, firstGoal: Position3D, maxMissions: number, isRoundTrip: boolean, baseLocation?: Position3D) {
        this.start = { ...start };
        this.goal = { ...firstGoal };
        this.path = [this.start]; // Initialize path with start pos
        this.status = 'IDLE';
        this.deliveryTimes = [];
        this.destructionTime = undefined;
        this.assignedTasksLog = [];
        // Re-planning reuses the same Drone objects, so clear everything the previous run produced
        this.scanLog = [];
        this.scanTimes = [];
        this.battery = this.maxBattery;
        this.legFailures = 0;
        this.lastLegFailed = false;
        this.stationLegFailures = 0;
        this.stationFallbacks = 0;

        // Configure Controller
        this.mission.warehouseLocation = baseLocation ? { ...baseLocation } : { ...start };
        this.mission.configure(maxMissions, isRoundTrip);
        this.mission.reset();
        this.mission.assignNewMission(firstGoal);
    }

    /**
     * Appends a newly planned path segment. 
     * Registers the target as a PENDING (in-flight) scan so other drones exclude it from reassignment,
     * but does NOT mark it as fully scanned until the drone physically arrives at that tick.
     * @param isScanning True if this segment targets a pallet (Outbound or mid-Tour)
     */
    public appendPath(newLeg: Position3D[], isScanning: boolean) {
        if (newLeg.length === 0) return;
        // A one-cell leg means the drone already is at its goal (e.g. it charged on a station that is
        // also the pallet's hover cell): nothing to fly, but a scan there still has to be recorded.
        this.path.push(...newLeg.slice(1));

        // Register the arrival tick in scanLog so App.tsx can tick-gate coloring correctly.
        // The allScanned exclusion in SimulationManager uses currentPalletId + currentCluster (in-flight),
        // NOT scanLog, to avoid prematurely marking pallets as done.
        if (isScanning && this.mission.currentPalletId) {
            this.scanLog = this.scanLog || [];
            const scanTick = this.path.length - 1;
            // Only push if this palletId isn't already queued (prevent duplicates for re-planned legs)
            const alreadyQueued = this.scanLog.some(e => e.palletId === this.mission.currentPalletId);
            if (!alreadyQueued) {
                this.scanLog.push({ tick: scanTick, palletId: this.mission.currentPalletId! });
            }
        }
        this.status = 'FLYING';
    }

    /**
     * Returns the drone's physical state at a given time tick.
     * Handles battery logic (including recharging at base), stopping, destruction, falling physics,
     * and package visibility (pick up at base, drop at goal).
     */
    getSnapshotAt(tick: number, chargeStations: Position3D[], batteryEnabled: boolean = true) {
        // 1. Check for Collision Destruction
        if (this.destructionTime !== undefined && tick >= this.destructionTime) {
            // Freeze at destruction time. Use destructionTime index, not current tick.
            const crashIdx = Math.min(this.destructionTime, this.path.length - 1);
            const crashPos = (this.path.length > 0) ? this.path[crashIdx] : this.start;
            return {
                position: crashPos,
                battery: 0,
                isDestroyed: true,
                isDeadBattery: false,
                isRecharging: false,
                hasPackage: false
            };
        }

        // 2. Calculate State (Battery & Package) up to this tick
        const { battery, hasPackage, isRecharging, deathTick } = this.calculateStateAt(tick, chargeStations, batteryEnabled);

        // 3. Check for Battery Death (Falling)
        if (batteryEnabled && deathTick !== undefined && tick >= deathTick) {
            // Physics: FALLING LOGIC
            const deathPos = this.path[Math.min(deathTick, this.path.length - 1)];
            const timeSinceDeath = tick - deathTick;

            // Fall speed logic
            const fallY = Math.max(0, deathPos.y - (timeSinceDeath * 0.8));

            const currentPos = {
                x: deathPos.x,
                y: fallY,
                z: deathPos.z
            };

            return {
                position: currentPos,
                battery: 0,
                isDestroyed: false,
                isDeadBattery: true,
                isRecharging: false,
                hasPackage: hasPackage // Falls with the package
            };
        }

        // 4. Normal Operation
        const effectiveTick = Math.min(tick, this.path.length - 1);
        const position = (this.path.length > 0) ? this.path[effectiveTick] : this.start;

        // If finished and waiting at end
        if (tick >= this.path.length && this.path.length > 0) {
            return {
                position: this.path[this.path.length - 1],
                battery: battery, // Keeps last calculated battery
                isDestroyed: false,
                isDeadBattery: false,
                isRecharging: false,
                hasPackage: false // Finished usually means delivered 
            };
        }

        return {
            position,
            battery,
            isDestroyed: false,
            isDeadBattery: false,
            isRecharging,
            hasPackage
        };
    }

    /** State after the last tick `calculateStateAt` replayed, with the inputs it depended on. */
    private replayCheckpoint?: {
        path: Position3D[]; index: number; pos: Position3D; battery: number; hasPackage: boolean;
        deathTick: number | undefined; recharging: boolean; stations: Position3D[]; batteryEnabled: boolean;
        deliveryTimes: number[] | undefined; deliveryCount: number; maxBattery: number; drain: number;
        chargeRate: number; whX: number; whY: number; whZ: number;
    };

    /**
     * Iterates through the path to calculate battery drain, recharges, and package state.
     * Made Public to allow SimulationManager to detect battery failures for logging.
     */
    public calculateStateAt(tick: number, chargeStations: Position3D[], batteryEnabled: boolean) {
        if (!this.path || this.path.length === 0) {
            return { battery: this.maxBattery, hasPackage: true, isRecharging: false, deathTick: undefined };
        }

        let battery = this.maxBattery;
        let hasPackage = true; // Starts with package
        let deathTick: number | undefined = undefined;
        let isRecharging = false;

        const model = this.batteryModel;
        const maxPathIndex = this.path.length - 1;
        const deliverySet = new Set(this.deliveryTimes || []);

        // Resume from the last replayed tick when nothing before it changed (the path only grows by push)
        const wh = this.mission.warehouseLocation;
        const c = this.replayCheckpoint;
        let from = 0;
        if (c && c.path === this.path && c.index <= tick && c.index <= maxPathIndex && this.path[c.index] === c.pos
            && c.stations === chargeStations && c.batteryEnabled === batteryEnabled && c.deliveryTimes === this.deliveryTimes
            && c.deliveryCount === (this.deliveryTimes?.length ?? 0) && c.maxBattery === this.maxBattery
            && c.drain === this.drainMultiplier && c.chargeRate === this.chargeRatePercent
            && c.whX === wh.x && c.whY === wh.y && c.whZ === wh.z) {
            battery = c.battery;
            hasPackage = c.hasPackage;
            deathTick = c.deathTick;
            if (c.index === tick) isRecharging = c.recharging;
            from = c.index + 1;
        }

        let last = -1;
        let rechargingAtLast = false;
        for (let i = from; i <= tick && i <= maxPathIndex; i++) {
            // -- Package Logic --

            // If this tick matches a delivery time, we drop the package
            if (deliverySet.has(i)) {
                hasPackage = false;
            }

            // -- Movement & Battery Logic --
            if (i > 0) {
                const step = this.batteryStep(model, battery, this.path[i - 1], this.path[i], chargeStations, batteryEnabled);
                // Flagged only while the battery is actually filling up
                if (i === tick) isRecharging = step.charging;
                battery = step.battery;

                // If at base and waiting, and we don't have a package, we pick one up (Reloading)
                if (step.onCharger === 'base' && !hasPackage) {
                    hasPackage = true;
                }

                // Death Check
                if (batteryEnabled && battery <= 0 && deathTick === undefined) {
                    deathTick = i;
                }
                rechargingAtLast = step.charging;
            } else {
                rechargingAtLast = false;
            }
            last = i;
        }

        if (last >= 0) {
            this.replayCheckpoint = {
                path: this.path, index: last, pos: this.path[last], battery, hasPackage, deathTick, recharging: rechargingAtLast,
                stations: chargeStations, batteryEnabled, deliveryTimes: this.deliveryTimes, deliveryCount: this.deliveryTimes?.length ?? 0,
                maxBattery: this.maxBattery, drain: this.drainMultiplier, chargeRate: this.chargeRatePercent, whX: wh.x, whY: wh.y, whZ: wh.z,
            };
        }

        return { battery: Math.max(0, battery), hasPackage, isRecharging, deathTick };
    }

    /** The battery model with this drone's capacity, charge rate and drain. */
    public get batteryModel(): BatteryModel {
        return new BatteryModel(this.maxBattery, this.chargeRatePercent, this.drainMultiplier);
    }

    /** One tick of the battery replay: which charger (if any) the drone waits on, then the battery model. */
    private batteryStep(model: BatteryModel, battery: number, prev: Position3D, curr: Position3D, chargeStations: Position3D[], batteryEnabled: boolean) {
        const isWaiting = this.isWaiting(prev, curr);
        const atBase = curr.x === this.mission.warehouseLocation.x &&
            curr.y === this.mission.warehouseLocation.y &&
            curr.z === this.mission.warehouseLocation.z;
        const onCharger: ChargerKind | null = !isWaiting ? null : atBase ? 'base' : this.isAtStation(curr, chargeStations) ? 'station' : null;
        return { ...model.step(battery, isWaiting, onCharger, batteryEnabled), onCharger };
    }

    /**
     * Every charging session in the planned path: consecutive ticks spent charging (battery below
     * full) on the dock or on one charging station, with the battery before and after.
     */
    public chargingSessions(chargeStations: Position3D[], batteryEnabled: boolean): ChargingSession[] {
        const sessions: ChargingSession[] = [];
        if (!batteryEnabled) return sessions;
        const model = this.batteryModel;
        let battery = this.maxBattery;
        let open: ChargingSession | null = null;
        for (let i = 1; i < this.path.length; i++) {
            const before = battery;
            const step = this.batteryStep(model, battery, this.path[i - 1], this.path[i], chargeStations, batteryEnabled);
            battery = step.battery;
            if (battery <= 0) break; // depleted: nothing after this happens
            if (step.charging && step.onCharger) {
                if (open && open.endTick === i - 1) {
                    open.endTick = i;
                    open.batteryTo = battery;
                } else {
                    open = { charger: step.onCharger, position: { ...this.path[i] }, startTick: i, endTick: i, batteryFrom: before, batteryTo: battery };
                    sessions.push(open);
                }
            }
        }
        return sessions;
    }

    private isAtStation(pos: Position3D, stations: Position3D[]): boolean {
        // Check if the drone is at a charging station (within 1 voxel distance)
        return stations.some(s => s.x === pos.x && s.y === pos.y && s.z === pos.z);
    }

    private isWaiting(prev: Position3D, curr: Position3D): boolean {
        // Check if the drone is waiting (position hasn't changed)
        return prev.x === curr.x && prev.y === curr.y && prev.z === curr.z;
    }
}


// Swarm class to manage multiple drones 
// Swarm is a collection of drones that work together to complete the mission 
export class Swarm {

    public drones: Drone[] = [];

    constructor(count: number) {
        // Drones initialized via resize because the number of drones can be changed by the user during runtime 
    }

    resize(count: number, battery: number) {
        this.drones = [];
        const colors = ['#ef4444', '#3b82f6', '#22c55e', '#eab308', '#a855f7', '#ec4899', '#f97316', '#06b6d4'];
        for (let i = 0; i < count; i++) {
            this.drones.push(new Drone(
                `agent-${i}-${Date.now()}`, // Unique ID for the drone 
                `Drone ${i + 1}`, // Display name for the drone 
                colors[i % colors.length], // Color for the drone 
                battery // Battery capacity for the drone 
            ));
        }
    }

    initializeScenario(world: World, maxAltitude: number) {
        // Initialize the scenario (start position, goal position, etc.) for all drones 
        const agents = this.drones;
        // Initial pallets are drawn without replacement: two drones sharing a first target would
        // share its hover cell, and the second arrival can never reach it (planner strands it).
        const palletPool = [...(world.pallets || [])];

        for (let i = 0; i < agents.length; i++) {
            const drone = agents[i]; // Get the drone 
            let start: Position3D; // Start position for the drone 

            // Assign Start - set to warehouse spawn location if available, otherwise random 
            if (world.warehouse) {
                start = world.warehouse.getSpawnLocation(i); // Get the spawn location for the drone 
            } else { //fallback: random unblocked free cell 
                let attempts = 0;
                while (attempts < 1000) {
                    start = {
                        x: Math.floor(random() * world.size),
                        y: Math.floor(random() * Math.min(world.size, maxAltitude)),
                        z: Math.floor(random() * world.size)
                    };
                    if (!world.isBlocked(start.x, start.y, start.z) && !this.isOccupied(start)) {
                        const onForkliftTrack = start.y <= 1 && (world.forklifts || []).some(fl => 
                            fl.path && fl.path.some(p => p.x === start.x && p.z === start.z)
                        );
                        if (!onForkliftTrack) break;
                    }
                    attempts++;
                }
                if (attempts >= 1000) start = { x: 0, y: 0, z: 0 };
            }
            drone.start = start;

            // Assign Initial Goal — set to real pallet positions in Warehouse mode 
            if (world.pallets && world.pallets.length > 0) {
                // Pick a random, not-yet-taken pallet for each drone (reuse only if drones outnumber pallets)
                const source = palletPool.length > 0 ? palletPool : world.pallets;
                const pickIdx = Math.floor(random() * source.length);
                const pallet = source[pickIdx];
                if (source === palletPool) palletPool.splice(pickIdx, 1);
                drone.goal = { ...pallet.position }; // Set the goal to the pallet position 
                drone.currentPalletId = pallet.id; // Set the current pallet ID 
                drone.currentScanType = pallet.payload_type; // Set the current scan type 
                // Keep MissionController in sync
                drone.mission.currentPalletId = pallet.id; // Keep MissionController in sync 
                drone.mission.currentScanType = pallet.payload_type;
                drone.initialAssignment = { goal: { ...pallet.position }, palletId: pallet.id, scanType: pallet.payload_type };
            } else {
                // Non-warehouse fallback: random unblocked free cell
                let attempts = 0;
                const minDistance = 4;
                while (attempts < 1000) {
                    const goal = {
                        x: Math.floor(random() * world.size),
                        y: Math.floor(random() * Math.min(world.size, maxAltitude)),
                        z: Math.floor(random() * world.size)
                    };
                    const dist = Math.abs(start.x - goal.x) + Math.abs(start.y - goal.y) + Math.abs(start.z - goal.z);
                    if (!world.isBlocked(goal.x, goal.y, goal.z) && dist > minDistance) {
                        drone.goal = goal;
                        break;
                    }
                    attempts++;
                }
                if (attempts >= 1000) drone.goal = { x: 0, y: 0, z: 0 };
                drone.initialAssignment = { goal: { ...drone.goal } };
            }
        }
    }

    private isOccupied(p: Position3D) {
        // Check if the position is occupied by any drone 
        return this.drones.some(a =>
            (a.start.x === p.x && a.start.y === p.y && a.start.z === p.z)
        );
    }
}
