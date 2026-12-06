import { Position3D, PathNode, SimulationIncident, MATH_CONSTANTS } from '../types';
import { World } from './World';
import { Swarm, Drone } from './Drone';
import { PATHFINDER_TIMEOUT_MS, MAX_TIMESTEPS, SCAN_TICKS } from '../SimulationConfig';

const TIMEOUT_MS = PATHFINDER_TIMEOUT_MS;

/** Failed plan attempts a drone may retry (waiting in place between tries) before giving up on a leg. */
export const MAX_LEG_RETRIES = 5;
/** Ticks a drone hovers in place after a failed plan before the next attempt. */
export const RETRY_WAIT_TICKS = 3;
/** Packs a grid cell into a number (valid for grid sides <= 64). */
export const cellKey = (p: Position3D): number => p.x + p.y * 64 + p.z * 4096;
/** Packs a grid cell and a time step into a number, as used by the reservation tables. */
export const spaceTimeKey = (p: Position3D, t: number): number => cellKey(p) + t * 262144;

/** Ticks a drone's goal cell stays reserved after arrival, so later plans avoid the parked drone. */
export const PARKING_TAIL_TICKS = 500;

const DIRECTIONS = [ // these are the 6 directions + wait
  { x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, // x-axis
  { x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 }, // y-axis
  { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 }, // z-axis
  { x: 0, y: 0, z: 0 },  // wait -> very important for collision avoidance and checking pallets
];

/**
 * Min-Heap priority queue for fast A* expansion (O(log N) push and pop).
 */
export class MinHeap<T> {
  private data: T[] = [];
  constructor(private compare: (a: T, b: T) => number) {}

  get size(): number {
    return this.data.length;
  }

  push(item: T): void {
    this.data.push(item);
    this.bubbleUp(this.data.length - 1);
  }

  pop(): T | undefined {
    if (this.data.length === 0) return undefined;
    const top = this.data[0];
    const bottom = this.data.pop()!;
    if (this.data.length > 0) {
      this.data[0] = bottom;
      this.bubbleDown(0);
    }
    return top;
  }

  private bubbleUp(idx: number): void {
    while (idx > 0) {
      const parentIdx = (idx - 1) >> 1;
      if (this.compare(this.data[idx], this.data[parentIdx]) < 0) {
        const tmp = this.data[idx];
        this.data[idx] = this.data[parentIdx];
        this.data[parentIdx] = tmp;
        idx = parentIdx;
      } else {
        break;
      }
    }
  }

  private bubbleDown(idx: number): void {
    const len = this.data.length;
    while (true) {
      let smallest = idx;
      const left = (idx << 1) + 1;
      const right = left + 1;
      if (left < len && this.compare(this.data[left], this.data[smallest]) < 0) {
        smallest = left;
      }
      if (right < len && this.compare(this.data[right], this.data[smallest]) < 0) {
        smallest = right;
      }
      if (smallest !== idx) {
        const tmp = this.data[idx];
        this.data[idx] = this.data[smallest];
        this.data[smallest] = tmp;
        idx = smallest;
      } else {
        break;
      }
    }
  }
}

/**
 * Read-only view of space-time occupancy. The A* search depends on this abstraction rather than
 * on the concrete table, so planners can layer extra constraints (e.g. CBS) over shared reservations.
 */
export interface ReservationView {
  isVertexReserved(key: number, requesterId?: string): boolean;
  isEdgeConflict(fromPos: Position3D, toPos: Position3D, time: number, requesterId?: string): boolean;
  /** Optional: whether `requesterId` may stay parked at `pos` from `arrivalTime` onward. */
  canHoldGoal?(pos: Position3D, arrivalTime: number, requesterId?: string): boolean;
}

/**
 * Read-only view that only exposes reservations held by the given owners (e.g. forklifts for
 * Naive planning, which ignores other drones). Reads through to the shared table without copying.
 */
export class OwnerFilteredView implements ReservationView {
  constructor(
    private readonly base: SpaceTimeReservations,
    private readonly owners: ReadonlySet<string>
  ) {}

  public isVertexReserved(key: number, requesterId?: string): boolean {
    const owner = this.base.getVertexOwner(key);
    return owner !== undefined && owner !== requesterId && this.owners.has(owner);
  }

  public isEdgeConflict(fromPos: Position3D, toPos: Position3D, time: number, requesterId?: string): boolean {
    const owner = this.base.getOpposingEdgeOwner(fromPos, toPos, time);
    return owner !== undefined && owner !== requesterId && this.owners.has(owner);
  }
}

/** Anything the search can query: a reservation view or a legacy set of vertex keys. */
export type ReservationSource = ReservationView | Set<number>;

/** Where a drone starts its next leg and what it may spend on it. */
export interface LegContext {
  target: Position3D;
  startPos: Position3D;
  startTime: number;
  availableEnergy: number | undefined;
  /** Ticks the drone hovers on the goal after arriving to scan a pallet (0 if the leg is no scan). */
  scanTicks: number;
}

/** One owner's reserved keys grouped by time step, with the latest step that has keys. */
interface OwnerKeyIndex {
  byTime: Map<number, number[]>;
  maxTime: number;
}

/**
 * 4D Space-Time Reservation Table with vertex ownership and edge conflict prevention.
 */
export class SpaceTimeReservations implements ReservationView {
  /**
   * Owners grouped by time step, then by cell (vertices) or by cell * 8 + direction (moves). The
   * flat space-time key passes 2^31 after step 8192, where V8 stores it as a slower heap number,
   * and a flat table keeps the whole past. Per step, the keys stay small integers, and steps no
   * drone can plan into any more are dropped as a whole (see pruneBefore).
   */
  private vertexOwners = new Map<number, Map<number, string>>();
  /** Moves between neighbouring cells. */
  private edgeOwners = new Map<number, Map<number, string>>();
  /** Any other move (never made by the planners), keyed by text. */
  private farEdgeOwners = new Map<string, string>();
  private vertexCount = 0;
  /** Steps before this one were dropped by pruneBefore. */
  private prunedBefore = 0;
  /**
   * Keys each owner has reserved, grouped by time step, so clearOwnerFromTime visits only the steps it
   * clears instead of the owner's whole history. A key may outlive its reservation here (e.g. after
   * another owner took the cell), so clearing checks the owner.
   */
  private vertexKeysByOwner = new Map<string, OwnerKeyIndex>();
  private edgeKeysByOwner = new Map<string, OwnerKeyIndex>();

  private static index(byOwner: Map<string, OwnerKeyIndex>, ownerId: string, key: number, time: number): void {
    let index = byOwner.get(ownerId);
    if (!index) byOwner.set(ownerId, index = { byTime: new Map(), maxTime: -1 });
    let keys = index.byTime.get(time);
    if (!keys) index.byTime.set(time, keys = []);
    keys.push(key);
    if (time > index.maxTime) index.maxTime = time;
  }

  /** Deletes the owner's keys at `fromTime` and later from `owners`, where the owner still holds them. */
  private static clearIndexFrom(index: OwnerKeyIndex | undefined, owners: Map<number, Map<number, string>>, ownerId: string, fromTime: number): number {
    if (!index || index.maxTime < fromTime) return 0;
    let removed = 0;
    for (let t = Math.max(0, fromTime); t <= index.maxTime; t++) {
      const keys = index.byTime.get(t);
      if (!keys) continue;
      const atT = owners.get(t);
      if (atT) {
        for (const key of keys) if (atT.get(key) === ownerId) { atT.delete(key); removed++; }
        if (atT.size === 0) owners.delete(t);
      }
      index.byTime.delete(t);
    }
    index.maxTime = fromTime - 1;
    return removed;
  }

  private static ownerAt(owners: Map<number, Map<number, string>>, time: number, key: number): string | undefined {
    const atT = owners.get(time);
    return atT === undefined ? undefined : atT.get(key);
  }

  /**
   * Drops every reservation before `time`. Safe when no drone will plan or query a step before
   * `time` again, i.e. `time` is at most the earliest path end of the drones still planning.
   */
  public pruneBefore(time: number): void {
    if (time <= this.prunedBefore) return;
    for (let t = this.prunedBefore; t < time; t++) {
      const atT = this.vertexOwners.get(t);
      if (atT) { this.vertexCount -= atT.size; this.vertexOwners.delete(t); }
      this.edgeOwners.delete(t);
    }
    for (const byOwner of [this.vertexKeysByOwner, this.edgeKeysByOwner]) {
      for (const index of byOwner.values()) {
        for (let t = this.prunedBefore; t < time; t++) index.byTime.delete(t);
      }
    }
    for (const key of this.farEdgeOwners.keys()) {
      if (parseInt(key.substring(0, key.indexOf(':')), 10) < time) this.farEdgeOwners.delete(key);
    }
    this.prunedBefore = time;
  }

  /**
   * Packs a move from `from` to a neighbouring (or the same) cell into a number within its time
   * step: the cell key of the start times 8, plus the direction (0 to 5, or 6 for a wait).
   * Undefined when the cells are not neighbours.
   */
  private static edgeKey(from: Position3D, to: Position3D): number | undefined {
    const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
    let dir: number;
    if (dy === 0 && dz === 0) dir = dx === 1 ? 0 : dx === -1 ? 1 : dx === 0 ? 6 : -1;
    else if (dx === 0 && dz === 0) dir = dy === 1 ? 2 : dy === -1 ? 3 : -1;
    else if (dx === 0 && dy === 0) dir = dz === 1 ? 4 : dz === -1 ? 5 : -1;
    else dir = -1;
    return dir < 0 ? undefined : cellKey(from) * 8 + dir;
  }

  public addVertex(key: number, ownerId: string): void {
    const time = Math.floor(key / 262144);
    const cell = key - time * 262144;
    let atT = this.vertexOwners.get(time);
    if (!atT) this.vertexOwners.set(time, atT = new Map());
    if (!atT.has(cell)) this.vertexCount++;
    atT.set(cell, ownerId);
    SpaceTimeReservations.index(this.vertexKeysByOwner, ownerId, cell, time);
  }

  public addEdge(fromPos: Position3D, toPos: Position3D, time: number, ownerId: string): void {
    const key = SpaceTimeReservations.edgeKey(fromPos, toPos);
    if (key === undefined) {
      this.farEdgeOwners.set(`${time}:${cellKey(fromPos)}->${cellKey(toPos)}`, ownerId);
      return;
    }
    let atT = this.edgeOwners.get(time);
    if (!atT) this.edgeOwners.set(time, atT = new Map());
    atT.set(key, ownerId);
    SpaceTimeReservations.index(this.edgeKeysByOwner, ownerId, key, time);
  }

  public isVertexReserved(key: number, requesterId?: string): boolean {
    const owner = this.getVertexOwner(key);
    if (!owner) return false;
    if (requesterId && owner === requesterId) return false; // Allowed to wait on own position
    return true;
  }

  public isEdgeConflict(fromPos: Position3D, toPos: Position3D, time: number, requesterId?: string): boolean {
    const owner = this.getOpposingEdgeOwner(fromPos, toPos, time);
    if (!owner) return false;
    if (requesterId && owner === requesterId) return false;
    return true;
  }

  /** Owner of the vertex reservation, if any. */
  public getVertexOwner(key: number): string | undefined {
    const time = Math.floor(key / 262144);
    return SpaceTimeReservations.ownerAt(this.vertexOwners, time, key - time * 262144);
  }

  /** Owner of a move from `toPos` to `fromPos` in the same step, i.e. a head-on swap partner. */
  public getOpposingEdgeOwner(fromPos: Position3D, toPos: Position3D, time: number): string | undefined {
    const key = SpaceTimeReservations.edgeKey(toPos, fromPos);
    if (key === undefined) {
      return this.farEdgeOwners.size === 0 ? undefined : this.farEdgeOwners.get(`${time}:${cellKey(toPos)}->${cellKey(fromPos)}`);
    }
    return SpaceTimeReservations.ownerAt(this.edgeOwners, time, key);
  }

  public clearOwnerFromTime(ownerId: string, fromTime: number): void {
    this.vertexCount -= SpaceTimeReservations.clearIndexFrom(this.vertexKeysByOwner.get(ownerId), this.vertexOwners, ownerId, fromTime);
    SpaceTimeReservations.clearIndexFrom(this.edgeKeysByOwner.get(ownerId), this.edgeOwners, ownerId, fromTime);

    for (const [edgeKey, owner] of this.farEdgeOwners.entries()) {
      if (owner === ownerId && parseInt(edgeKey.substring(0, edgeKey.indexOf(':')), 10) >= fromTime) {
        this.farEdgeOwners.delete(edgeKey);
      }
    }
  }

  // Set-like compatibility
  public has(key: number): boolean {
    return this.getVertexOwner(key) !== undefined;
  }

  public add(key: number): this {
    this.addVertex(key, 'RESERVED');
    return this;
  }

  public get size(): number {
    return this.vertexCount;
  }
}

export abstract class PathFindingStrategy {
  abstract name: string;
  abstract description: string;
  abstract isSafe: boolean;
  protected maxTimeSteps: number;

  constructor(maxTimeSteps: number = 200) {
    this.maxTimeSteps = maxTimeSteps;
  }

  public setMaxTimeSteps(steps: number) {
    this.maxTimeSteps = steps;
  }

  abstract planLeg(
    swarm: Swarm,
    world: World,
    globalStartTime: number,
    reservedSpaceTime: SpaceTimeReservations | Set<number>,
    maxAltitude?: number,
    batteryEnabled?: boolean
  ): void;

  protected heuristic(a: Position3D, b: Position3D): number {
    return Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z);
  }

  /**
   * If `pos` is blocked, BFS outward to find the nearest free neighbor.
   * This allows drone goals to be set to pallet center positions even though pallets are blocked voxels.
   * Guarantees safe hover positions outside forklift sweep corridors at y <= 1, never picking y <= 1 in forklift corridors.
   */
  protected nearestFreeNeighbor(
    pos: Position3D,
    world: World,
    maxAltitude?: number,
    reserved?: ReservationSource,
    time?: number,
    requesterId?: string
  ): Position3D {
    const isForkliftZone = (x: number, y: number, z: number) => {
      if (y > 1) return false;
      return (world.forklifts || []).some(fl => fl.path && fl.path.some(p => p.x === x && p.z === z));
    };

    const isReserved = (p: Position3D) => {
      if (!reserved || time === undefined) return false;
      const k = this.key(p, time);
      return this.isCellReserved(reserved, k, requesterId);
    };

    if (!world.isBlocked(pos.x, pos.y, pos.z) && 
        (maxAltitude === undefined || pos.y <= maxAltitude) && 
        !isForkliftZone(pos.x, pos.y, pos.z) &&
        !isReserved(pos)) {
      return pos;
    }

    const queue: Position3D[] = [pos];
    const visited = new Set<string>();
    visited.add(`${pos.x},${pos.y},${pos.z}`);
    let fallbackElevated: Position3D | null = null;

    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const dir of DIRECTIONS) {
        if (dir.x === 0 && dir.y === 0 && dir.z === 0) continue;
        const nx = curr.x + dir.x;
        const ny = curr.y + dir.y;
        const nz = curr.z + dir.z;
        const key = `${nx},${ny},${nz}`;
        if (visited.has(key)) continue;
        visited.add(key);
        if (nx < 0 || ny < 0 || nz < 0 || nx >= world.size || ny >= world.size || nz >= world.size) continue;
        if (maxAltitude !== undefined && ny > maxAltitude) continue;

        if (!world.isBlocked(nx, ny, nz)) {
          const candidate: Position3D = { x: nx, y: ny, z: nz };
          const inFlZone = isForkliftZone(nx, ny, nz);
          const cellReserved = isReserved(candidate);

          if (!inFlZone && !cellReserved) {
            return candidate;
          }
          // If in forklift zone, elevate to y = 2 if free
          if (inFlZone && ny <= 1) {
            const elevatedY = Math.min(2, maxAltitude !== undefined ? maxAltitude : 2);
            if (!world.isBlocked(nx, elevatedY, nz) && !isReserved({ x: nx, y: elevatedY, z: nz })) {
              if (!fallbackElevated) fallbackElevated = { x: nx, y: elevatedY, z: nz };
            }
          }
        }
        if (visited.size < 300) queue.push({ x: nx, y: ny, z: nz });
      }
    }
    return fallbackElevated || pos;
  }

  protected reconstructPath(node: PathNode): Position3D[] {
    const path: Position3D[] = [];
    let curr: PathNode | null = node;
    while (curr) {
      path.unshift({ x: curr.x, y: curr.y, z: curr.z });
      curr = curr.parent;
    }
    return path;
  }

  /**
   * Resolves a (possibly blocked) goal to a hover cell. Cells another drone is reserved on at the
   * end of the search horizon are skipped: those are drones parked at their own goal, and a goal
   * sharing their cell can never be reached.
   */
  protected resolveGoal(
    goal: Position3D,
    world: World,
    maxAltitude: number | undefined,
    reserved: ReservationSource,
    startTime: number,
    maxSearchDepth: number | undefined,
    requesterId?: string
  ): Position3D {
    const horizon = startTime + (maxSearchDepth ?? world.size * 4);
    return this.nearestFreeNeighbor(goal, world, maxAltitude, reserved, horizon, requesterId);
  }

  /** Resolves where a drone starts its next leg, or null if it has nothing to plan. */
  protected getLegContext(drone: Drone, world: World, batteryEnabled: boolean): LegContext | null {
    const target = drone.mission.getNextTarget();
    if (!target || drone.status === 'STRANDED') return null;

    const startPos = drone.path[drone.path.length - 1] || drone.start;
    const startTime = drone.path.length > 0 ? drone.path.length - 1 : 0;
    // Search energy is counted in nominal β units, so the budget is the battery over the drain multiplier
    const scanTicks = this.isScanLeg(drone) ? SCAN_TICKS : 0;
    // The scan's hover ticks come out of the same budget as the flight
    const availableEnergy = batteryEnabled
      ? drone.calculateStateAt(startTime, world.chargeStations, batteryEnabled).battery / drone.drainMultiplier
        - scanTicks * MATH_CONSTANTS.BETA_HOVER
      : undefined;
    return { target, startPos, startTime, availableEnergy, scanTicks };
  }

  /** True if the drone's current leg ends at a pallet it scans (a single task or a tour stop). */
  protected isScanLeg(drone: Drone): boolean {
    return drone.mission.state === 'OUTBOUND' || drone.mission.state === 'EXECUTING_TOUR';
  }

  /** The leg followed by the scan: the drone hovers on its goal for the leg's scan ticks. */
  protected withScan(drone: Drone, path: Position3D[]): Position3D[] {
    if (!this.isScanLeg(drone) || path.length === 0) return path;
    const goal = path[path.length - 1];
    return [...path, ...Array.from({ length: SCAN_TICKS }, () => ({ ...goal }))];
  }

  /** True if no one holds the goal cell during the `holdTicks` ticks after arrival. */
  protected isGoalFreeFor(reserved: ReservationSource, pos: Position3D, arrivalTime: number, holdTicks: number, requesterId?: string): boolean {
    for (let t = arrivalTime + 1; t <= arrivalTime + holdTicks; t++) {
      if (t > this.maxTimeSteps || this.isCellReserved(reserved, this.key(pos, t), requesterId)) return false;
    }
    return true;
  }

  /**
   * Appends a planned leg to the drone and publishes it to the shared reservations: the trajectory,
   * its directed edges, and a parking tail at the goal so later planners avoid the resting drone.
   */
  protected commitLeg(
    drone: Drone,
    path: Position3D[],
    startTime: number,
    reserved: SpaceTimeReservations | Set<number>
  ): void {
    path = this.withScan(drone, path);
    drone.appendPath(path, this.isScanLeg(drone));
    this.markLegPlanned(drone);

    const lastPos = path[path.length - 1];
    const arrivalTime = startTime + path.length - 1;

    if (reserved instanceof SpaceTimeReservations) {
      // Drop the stale parking tail from the previous leg before publishing the new trajectory
      reserved.clearOwnerFromTime(drone.id, startTime);
      path.forEach((p, idx) => {
        const t = startTime + idx;
        reserved.addVertex(this.key(p, t), drone.id);
        if (idx > 0) reserved.addEdge(path[idx - 1], p, t - 1, drone.id);
      });
      const tailEnd = Math.min(arrivalTime + PARKING_TAIL_TICKS, this.maxTimeSteps);
      for (let t = arrivalTime + 1; t <= tailEnd; t++) {
        const k = this.key(lastPos, t);
        // Never take over another drone's reservation: overwriting it (and later clearing our own)
        // erased that drone's path from the table. The parked drone's next leg, planned from its
        // arrival, has to leave before the other drone passes.
        if (reserved.isVertexReserved(k, drone.id)) break;
        reserved.addVertex(k, drone.id);
      }
    } else {
      path.forEach((p, idx) => reserved.add(this.key(p, startTime + idx)));
      for (let w = 1; w < 50; w++) reserved.add(this.key(lastPos, arrivalTime + w));
    }
  }

  /** Resets a drone's retry bookkeeping after a leg was planned successfully. */
  protected markLegPlanned(drone: Drone): void {
    drone.legFailures = 0;
    drone.lastLegFailed = false;
  }

  /**
   * Handles a leg with no path. The drone hovers in place for RETRY_WAIT_TICKS so the next cycle
   * re-plans against a later, less congested reservation state. A drone carrying a task is never
   * stranded here: after MAX_LEG_RETRIES the SimulationManager abandons the task instead. A drone
   * that cannot get home (or has nothing to abandon) is stranded once the retries run out.
   */
  protected handleLegFailure(
    drone: Drone,
    startPos: Position3D,
    startTime: number,
    reserved: SpaceTimeReservations | Set<number>
  ): void {
    drone.legFailures++;
    drone.lastLegFailed = true;

    const hasTask = drone.mission.state === 'OUTBOUND' || drone.mission.state === 'EXECUTING_TOUR';
    const outOfTime = startTime + RETRY_WAIT_TICKS >= this.maxTimeSteps;

    if (outOfTime || (!hasTask && drone.legFailures > MAX_LEG_RETRIES)) {
      drone.status = 'STRANDED';
      if (reserved instanceof SpaceTimeReservations) {
        const tailEnd = Math.min(startTime + PARKING_TAIL_TICKS, this.maxTimeSteps);
        for (let t = startTime; t <= tailEnd; t++) {
          const k = this.key(startPos, t);
          if (!reserved.isVertexReserved(k, drone.id)) reserved.addVertex(k, drone.id);
        }
      } else {
        reserved.add(this.key(startPos, startTime + 1));
      }
      return;
    }

    // Hover in place, then retry next cycle. Cells already owned by someone else are not
    // overwritten (the drone's own parking tail from its previous leg normally covers them).
    const waitLeg: Position3D[] = [];
    for (let w = 0; w <= RETRY_WAIT_TICKS; w++) {
      waitLeg.push({ ...startPos });
      if (w > 0 && reserved instanceof SpaceTimeReservations) {
        const k = this.key(startPos, startTime + w);
        if (!reserved.isVertexReserved(k, drone.id)) reserved.addVertex(k, drone.id);
      }
    }
    drone.appendPath(waitLeg, false);
  }

  protected key(p: Position3D, t: number): number {
    return spaceTimeKey(p, t);
  }

  protected isCellReserved(
    reserved: ReservationSource,
    key: number,
    requesterId?: string
  ): boolean {
    if (reserved instanceof Set) return reserved.has(key);
    return reserved.isVertexReserved(key, requesterId);
  }

  protected isEdgeConflict(
    reserved: ReservationSource,
    fromPos: Position3D,
    toPos: Position3D,
    time: number,
    requesterId?: string
  ): boolean {
    if (reserved instanceof Set) return false;
    return reserved.isEdgeConflict(fromPos, toPos, time, requesterId);
  }

  /** A goal only counts as reached if the drone may stay parked there (when the view can tell). */
  protected canHoldGoal(
    reserved: ReservationSource,
    pos: Position3D,
    arrivalTime: number,
    requesterId?: string
  ): boolean {
    if (reserved instanceof Set || !reserved.canHoldGoal) return true;
    return reserved.canHoldGoal(pos, arrivalTime, requesterId);
  }

  protected findPath(
    start: Position3D,
    goal: Position3D,
    startTime: number,
    world: World,
    reserved: ReservationSource,
    maxEnergy?: number,
    deadline?: number,
    maxAltitude?: number,
    maxSearchDepth?: number,
    requesterId?: string,
    holdTicks: number = 0
  ): { path: Position3D[], finalEnergy: number } | null {

    const effectiveGoal = this.resolveGoal(goal, world, maxAltitude, reserved, startTime, maxSearchDepth, requesterId);

    const startNode: PathNode = {
      ...start, g: 0, h: this.heuristic(start, effectiveGoal), f: 0, parent: null, time: startTime, energy: 0
    };
    startNode.f = startNode.g + startNode.h;

    const openHeap = new MinHeap<PathNode>((a, b) => a.f - b.f);
    openHeap.push(startNode);
    const bestG = new Map<number, number>();
    bestG.set(this.key(start, startTime), 0);

    const closedSet = new Set<number>();
    let nodesExpanded = 0;

    while (openHeap.size > 0) {
      if ((nodesExpanded & 63) === 0) {
        if (deadline && performance.now() > deadline) throw new Error("Pathfinding Timeout");
      }
      nodesExpanded++;

      const current = openHeap.pop()!;

      if (current.x === effectiveGoal.x && current.y === effectiveGoal.y && current.z === effectiveGoal.z &&
          this.isGoalFreeFor(reserved, current, current.time, holdTicks, requesterId) &&
          this.canHoldGoal(reserved, current, current.time, requesterId)) {
        return { path: this.reconstructPath(current), finalEnergy: current.energy };
      }

      if (current.time >= this.maxTimeSteps) continue;
      if (maxSearchDepth !== undefined && (current.time - startTime) >= maxSearchDepth) continue;
      if (maxEnergy !== undefined && current.energy > maxEnergy) continue;

      const closedKey = this.key(current, current.time);
      if (closedSet.has(closedKey)) continue;
      closedSet.add(closedKey);

      for (const dir of DIRECTIONS) {
        const nx = current.x + dir.x;
        const ny = current.y + dir.y;
        const nz = current.z + dir.z;

        if (world.isBlocked(nx, ny, nz)) continue;
        if (maxAltitude !== undefined && ny > maxAltitude) continue;

        const nextTime = current.time + 1;
        const nextPos: Position3D = { x: nx, y: ny, z: nz };
        const nextKey = this.key(nextPos, nextTime);

        if (this.isCellReserved(reserved, nextKey, requesterId)) continue;
        if (nx !== current.x || ny !== current.y || nz !== current.z) {
          if (this.isEdgeConflict(reserved, current, nextPos, current.time, requesterId)) continue;
        }

        const stepCost = (nx === current.x && ny === current.y && nz === current.z) ? MATH_CONSTANTS.BETA_HOVER : MATH_CONSTANTS.BETA_FLY;
        const energy = current.energy + stepCost;

        if (maxEnergy !== undefined && energy > maxEnergy) continue;

        const g = current.g + 1;
        if (bestG.has(nextKey) && bestG.get(nextKey)! <= g) continue;
        bestG.set(nextKey, g);

        const h = this.heuristic(nextPos, effectiveGoal);
        const f = g + h;

        const neighborNode: PathNode = {
          x: nx, y: ny, z: nz, g, h, f, parent: current, time: nextTime, energy
        };

        openHeap.push(neighborNode);
      }
    }
    return null;
  }
}

export class NaivePlanner extends PathFindingStrategy {
  name = "Naive (Unsafe)";
  description = "Agents plan selfishly. Collisions result in destruction.";
  isSafe = false;

  planLeg(
    swarm: Swarm,
    world: World,
    globalStartTime: number,
    reservedSpaceTime: SpaceTimeReservations | Set<number>,
    maxAltitude: number,
    batteryEnabled: boolean
  ) {
    const deadline = performance.now() + TIMEOUT_MS;
    const maxLegDepth = world.size * 4;
    // In Naive planning, drones ignore each other, but must still avoid dynamic moving machinery (forklifts)
    const naiveReservations: ReservationSource = reservedSpaceTime instanceof SpaceTimeReservations
      ? new OwnerFilteredView(reservedSpaceTime, new Set(['FORKLIFT']))
      : new Set<number>();

    for (const drone of swarm.drones) {
      const leg = this.getLegContext(drone, world, batteryEnabled);
      if (!leg) continue;
      const { target, startPos, startTime, availableEnergy, scanTicks } = leg;

      const result = this.findPath(
        startPos,
        target,
        startTime,
        world,
        naiveReservations,
        availableEnergy,
        deadline,
        maxAltitude,
        maxLegDepth,
        drone.id,
        scanTicks
      );

      if (result) {
        drone.appendPath(this.withScan(drone, result.path), this.isScanLeg(drone));
        this.markLegPlanned(drone);
      } else {
        // Wait cells go to the shared table; other Naive drones never read them
        this.handleLegFailure(drone, startPos, startTime, reservedSpaceTime);
      }
    }
  }
}

export class CooperativePlanner extends PathFindingStrategy {
  name = "Cooperative A*";
  description = "Prioritized planning. Agents avoid each other's future paths.";
  isSafe = true;

  planLeg(
    swarm: Swarm,
    world: World,
    globalStartTime: number,
    reservedSpaceTime: SpaceTimeReservations | Set<number>,
    maxAltitude: number,
    batteryEnabled: boolean
  ) {
    const deadline = performance.now() + TIMEOUT_MS;
    const maxLegDepth = world.size * 4;

    for (const drone of swarm.drones) {
      const leg = this.getLegContext(drone, world, batteryEnabled);
      if (!leg) continue;
      const { target, startPos, startTime, availableEnergy, scanTicks } = leg;

      const result = this.findPath(
        startPos,
        target,
        startTime,
        world,
        reservedSpaceTime,
        availableEnergy,
        deadline,
        maxAltitude,
        maxLegDepth,
        drone.id,
        scanTicks
      );

      if (result) {
        this.commitLeg(drone, result.path, startTime, reservedSpaceTime);
      } else {
        this.handleLegFailure(drone, startPos, startTime, reservedSpaceTime);
      }
    }
  }
}

export class EnergySaverPlanner extends PathFindingStrategy {
  name = "Energy Saver";
  description = "Prioritizes battery conservation. Waiting is cheaper than moving.";
  isSafe = true;

  protected findPathEnergy(
    start: Position3D,
    goal: Position3D,
    startTime: number,
    world: World,
    reserved: ReservationSource,
    maxEnergy: number | undefined,
    deadline: number,
    maxAltitude?: number,
    maxSearchDepth?: number,
    requesterId?: string,
    holdTicks: number = 0
  ): { path: Position3D[], finalEnergy: number } | null {

    // Resolve blocked goal to the nearest free neighbor so A* can reach pallets
    const effectiveGoal = this.resolveGoal(goal, world, maxAltitude, reserved, startTime, maxSearchDepth, requesterId);

    const startNode: PathNode = {
      ...start, g: 0, h: this.heuristic(start, effectiveGoal) * MATH_CONSTANTS.BETA_FLY, f: 0, parent: null, time: startTime, energy: 0
    };
    startNode.f = startNode.g + startNode.h;

    const openHeap = new MinHeap<PathNode>((a, b) => a.f - b.f);
    openHeap.push(startNode);
    const bestG = new Map<number, number>();
    bestG.set(this.key(start, startTime), 0);

    let nodesExpanded = 0;

    while (openHeap.size > 0) {
      if ((nodesExpanded & 63) === 0) {
        if (performance.now() > deadline) throw new Error("Pathfinding Timeout");
      }
      nodesExpanded++;

      const current = openHeap.pop()!;

      if (current.x === effectiveGoal.x && current.y === effectiveGoal.y && current.z === effectiveGoal.z &&
          this.isGoalFreeFor(reserved, current, current.time, holdTicks, requesterId) &&
          this.canHoldGoal(reserved, current, current.time, requesterId)) {
        return { path: this.reconstructPath(current), finalEnergy: current.energy };
      }

      if (current.time >= this.maxTimeSteps) continue;
      if (maxSearchDepth !== undefined && (current.time - startTime) >= maxSearchDepth) continue;

      const currentKey = this.key(current, current.time);
      if (bestG.has(currentKey) && current.g > bestG.get(currentKey)!) continue;

      for (const dir of DIRECTIONS) {
        const nx = current.x + dir.x;
        const ny = current.y + dir.y;
        const nz = current.z + dir.z;

        if (world.isBlocked(nx, ny, nz)) continue;
        if (maxAltitude !== undefined && ny > maxAltitude) continue;

        const nextTime = current.time + 1;
        const nextPos: Position3D = { x: nx, y: ny, z: nz };
        const nextKey = this.key(nextPos, nextTime);

        if (this.isCellReserved(reserved, nextKey, requesterId)) continue;
        if (nx !== current.x || ny !== current.y || nz !== current.z) {
          if (this.isEdgeConflict(reserved, current, nextPos, current.time, requesterId)) continue;
        }

        const stepCost = (nx === current.x && ny === current.y && nz === current.z) ? MATH_CONSTANTS.BETA_HOVER : MATH_CONSTANTS.BETA_FLY;
        const newEnergy = current.energy + stepCost;
        if (maxEnergy !== undefined && newEnergy > maxEnergy) continue;

        const g = current.g + stepCost;
        if (bestG.has(nextKey) && bestG.get(nextKey)! <= g) continue;
        bestG.set(nextKey, g);

        const h = this.heuristic(nextPos, effectiveGoal) * MATH_CONSTANTS.BETA_FLY;
        const f = g + h;

        const neighborNode: PathNode = {
          x: nx, y: ny, z: nz, g, h, f, parent: current, time: nextTime, energy: newEnergy
        };

        openHeap.push(neighborNode);
      }
    }
    return null;
  }

  planLeg(
    swarm: Swarm,
    world: World,
    globalStartTime: number,
    reservedSpaceTime: SpaceTimeReservations | Set<number>,
    maxAltitude: number,
    batteryEnabled: boolean
  ) {
    const deadline = performance.now() + TIMEOUT_MS;
    const maxLegDepth = world.size * 4;

    for (const drone of swarm.drones) {
      const leg = this.getLegContext(drone, world, batteryEnabled);
      if (!leg) continue;
      const { target, startPos, startTime, availableEnergy, scanTicks } = leg;

      const result = this.findPathEnergy(
        startPos,
        target,
        startTime,
        world,
        reservedSpaceTime,
        availableEnergy,
        deadline,
        maxAltitude,
        maxLegDepth,
        drone.id,
        scanTicks
      );

      if (result) {
        this.commitLeg(drone, result.path, startTime, reservedSpaceTime);
      } else {
        this.handleLegFailure(drone, startPos, startTime, reservedSpaceTime);
      }
    }
  }
}

export class CollisionAnalyzer {
  static detect(
    swarm: Swarm,
    forklifts: { id: string; name: string; path: import('../types').Position3D[] }[] = [],
    warehouse: import('./Warehouse').Warehouse | null = null
  ): SimulationIncident[] {
    const incidents: SimulationIncident[] = [];
    const timeLocationMap = new Map<string, string[]>();

    const isInsideBase = (pos: import('../types').Position3D) => warehouse?.isOnDockFloor(pos) ?? false;

    const maxTicks = Math.max(...swarm.drones.map(d => d.path.length), 0) + 10;

    // --- 1. Drone vs Drone Vertex Collisions ---
    for (const drone of swarm.drones) {
      for (let t = 0; t < maxTicks; t++) {
        if (drone.status === 'STRANDED' && drone.destructionTime !== undefined && t > drone.destructionTime) continue;

        const pos = drone.path[Math.min(t, drone.path.length - 1)] || drone.start;
        if (isInsideBase(pos)) continue;

        const key = `${t},${pos.x},${pos.y},${pos.z}`;

        if (!timeLocationMap.has(key)) timeLocationMap.set(key, []);
        timeLocationMap.get(key)!.push(drone.id);
      }
    }

    timeLocationMap.forEach((agentIds, key) => {
      if (agentIds.length > 1) {
        const [tStr, xStr, yStr, zStr] = key.split(',');
        const time = parseInt(tStr, 10);
        const agentNames = agentIds.map(id => {
          const d = swarm.drones.find(a => a.id === id);
          return d ? d.name : id;
        });
        incidents.push({
          id: `col-${time}-${xStr}-${yStr}-${zStr}`,
          type: 'collision',
          time,
          position: { x: parseInt(xStr, 10), y: parseInt(yStr, 10), z: parseInt(zStr, 10) },
          agentIds,
          agentNames
        });
      }
    });

    // --- 2. Drone vs Drone Edge Swap Collisions ---
    for (let i = 0; i < swarm.drones.length; i++) {
      const d1 = swarm.drones[i];
      for (let j = i + 1; j < swarm.drones.length; j++) {
        const d2 = swarm.drones[j];
        for (let t = 1; t < maxTicks; t++) {
          if (d1.status === 'STRANDED' && d1.destructionTime !== undefined && t > d1.destructionTime) continue;
          if (d2.status === 'STRANDED' && d2.destructionTime !== undefined && t > d2.destructionTime) continue;

          const p1_prev = d1.path[Math.min(t - 1, d1.path.length - 1)] || d1.start;
          const p1_curr = d1.path[Math.min(t, d1.path.length - 1)] || d1.start;
          const p2_prev = d2.path[Math.min(t - 1, d2.path.length - 1)] || d2.start;
          const p2_curr = d2.path[Math.min(t, d2.path.length - 1)] || d2.start;

          if (isInsideBase(p1_curr) || isInsideBase(p2_curr)) continue;

          if (
            p1_prev.x === p2_curr.x && p1_prev.y === p2_curr.y && p1_prev.z === p2_curr.z &&
            p1_curr.x === p2_prev.x && p1_curr.y === p2_prev.y && p1_curr.z === p2_prev.z &&
            !(p1_prev.x === p1_curr.x && p1_prev.y === p1_curr.y && p1_prev.z === p1_curr.z)
          ) {
            incidents.push({
              id: `edge-col-${t}-${d1.id}-${d2.id}`,
              type: 'collision',
              time: t,
              position: p1_curr,
              agentIds: [d1.id, d2.id],
              agentNames: [d1.name, d2.name]
            });
          }
        }
      }
    }

    // --- 3. Drone vs Forklift Collisions ---
    if (forklifts.length > 0) {
      for (const drone of swarm.drones) {
        for (let t = 0; t < maxTicks; t++) {
          if (drone.status === 'STRANDED' && drone.destructionTime !== undefined && t > drone.destructionTime) continue;

          const dronePos = drone.path[Math.min(t, drone.path.length - 1)] || drone.start;
          if (isInsideBase(dronePos)) continue;

          for (const fl of forklifts) {
            if (!fl.path.length) continue;

            const flIdx = t % fl.path.length;
            const flPos = fl.path[flIdx];

            // Direct occupation hit
            const hits = (
              dronePos.x === flPos.x && dronePos.z === flPos.z &&
              (dronePos.y === flPos.y || dronePos.y === flPos.y + 1)
            );

            // Head-on phase-through swapping
            let swapped = false;
            if (t > 0) {
              const prevDronePos = drone.path[Math.min(t - 1, drone.path.length - 1)] || drone.start;
              const prevFlPos = fl.path[(t - 1) % fl.path.length];
              swapped = (
                prevDronePos.x === flPos.x && prevDronePos.z === flPos.z &&
                dronePos.x === prevFlPos.x && dronePos.z === prevFlPos.z &&
                (prevDronePos.y === flPos.y || prevDronePos.y === flPos.y + 1)
              );
            }

            if (hits || swapped) {
              incidents.push({
                id: `fl-col-${t}-${drone.id}-${fl.id}`,
                type: 'collision',
                time: t,
                position: dronePos,
                agentIds: [drone.id, fl.id],
                agentNames: [drone.name, fl.name]
              });
            }
          }
        }
      }
    }

    // De-duplicate by id
    const seen = new Set<string>();
    return incidents.filter(i => {
      if (seen.has(i.id)) return false;
      seen.add(i.id);
      return true;
    });
  }
}
