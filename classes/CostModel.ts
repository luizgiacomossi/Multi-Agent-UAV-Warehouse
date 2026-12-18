import { Agent, Task, MATH_CONSTANTS, Position3D, AllocationMode } from '../types';
import { random } from '../utils/Random';
import { TaskCluster } from './TaskCluster';
import Munkres from 'munkres-js';

export class CostModel {
  
  /**
   * Euclidean Distance between two 3D points
   */
  static distanceEuclidean(p1: Position3D, p2: Position3D): number {
    const dx = p1.x - p2.x;
    const dy = p1.y - p2.y;
    const dz = p1.z - p2.z;
    return Math.sqrt(dx*dx + dy*dy + dz*dz);
  }

  /** Grid (Manhattan) distance: the fewest moves between two cells, as drones fly along the six grid directions. */
  static distanceManhattan(p1: Position3D, p2: Position3D): number {
    return Math.abs(p1.x - p2.x) + Math.abs(p1.y - p2.y) + Math.abs(p1.z - p2.z);
  }

  /**
   * Get the drone's current physical position (end of current path or start location)
   */
  static getDroneCurrentPosition(drone: Agent): Position3D {
    return (drone.path && drone.path.length > 0) ? drone.path[drone.path.length - 1] : drone.start;
  }

  /**
   * Get the drone's current residual battery level
   */
  static getDroneCurrentBattery(drone: Agent): number {
    return drone.battery;
  }

  /**
   * Distance from `from` to the nearest place the drone can recharge: the base, or a charging
   * station when the drone is not required to return to the base.
   */
  static distanceToNearestCharger(from: Position3D, p_base: Position3D, chargingStations: Position3D[] = []): number {
    return Math.min(this.distanceManhattan(from, p_base), ...chargingStations.map(s => this.distanceManhattan(from, s)));
  }

  /**
   * Equation 13: Required Energy
   * e_req = \beta_{fly} \gamma (||p_i - p_k||_1 + ||p_k - p_{base}||_1) + \beta_{hover} t_{task}, grid (Manhattan) distances
   */
  static calculate_e_req(drone: Agent, task: Task, p_base: Position3D, chargingStations: Position3D[] = []): number {
    return this.requiredEnergyFrom(this.getDroneCurrentPosition(drone), task, p_base, chargingStations, this.drainOf(drone));
  }

  /** Equation 13 for a drone at `from` (e.g. a charger it could fly to first). */
  static requiredEnergyFrom(from: Position3D, task: Task, p_base: Position3D, chargingStations: Position3D[] = [], drain: number = 1): number {
    const dist_to_task = this.distanceManhattan(from, task.target);
    // Afterwards the drone must still reach a charger (the base, or the nearest station)
    const dist_to_base = this.distanceToNearestCharger(task.target, p_base, chargingStations);
    
    // Convert mathematical constants
    const beta_fly = MATH_CONSTANTS.BETA_FLY;
    const gamma = MATH_CONSTANTS.GAMMA;
    const beta_hover = MATH_CONSTANTS.BETA_HOVER;
    
    const nominal = beta_fly * gamma * (dist_to_task + dist_to_base) + (beta_hover * task.t_hover);
    return nominal * drain;
  }

  /**
   * Whether the allocation applies the energy part of Equation 14. Off only for the ablation of the
   * energy check (bench --no-energy-check): pallets are then assigned on payload alone.
   */
  static energyCheck = true;

  /**
   * Baseline for the energy check (bench --recharge-threshold): when set, the battery part of
   * Equation 14 is replaced by a fixed rule that accepts any task while the battery is at least this
   * share of the capacity (0 to 1). Below it the drone gets no task and goes to charge.
   */
  static rechargeThreshold: number | null = null;

  /** The battery part of the feasibility check, for the energy requirement `e_req`. */
  static batteryAllows(drone: Agent, e_req: number): boolean {
    if (this.rechargeThreshold !== null) return this.getDroneCurrentBattery(drone) >= this.rechargeThreshold * drone.maxBattery;
    if (!this.energyCheck) return true;
    return this.getDroneCurrentBattery(drone) >= e_req + MATH_CONSTANTS.DELTA_SAFE;
  }

  /** The energy part of Equation 14: the battery covers the requirement plus the safety margin. */
  static isAffordable(battery: number, e_req: number): boolean {
    return battery >= e_req + MATH_CONSTANTS.DELTA_SAFE;
  }

  /** Battery drain multiplier of a drone (1 = nominal β_fly / β_hover). */
  static drainOf(drone: Agent): number {
    return drone.drainMultiplier ?? 1;
  }

  /**
   * Equation 14: Feasibility Set (F_k)
   * Is agent capable of executing the task?
   */
  static is_feasible(drone: Agent, task: Task, e_req: number): boolean {
    // 1. Check Payload capability
    if (!drone.payload.includes(task.req_payload)) {
      return false;
    }
    
    // 2. Check Strict Safety Margin constraint
    return this.batteryAllows(drone, e_req);
  }

  /**
   * Equation 13 (Cluster variant): Calculates Required Energy for an mTSP Tour
   */
  static calculate_e_req_cluster(drone: Agent, cluster: TaskCluster, p_base: Position3D, chargingStations: Position3D[] = []): number {
    const currentPos = this.getDroneCurrentPosition(drone);
    // The tour this drone would fly: ordered from its own position, closed at the base
    const tour = cluster.planTour(currentPos, p_base);
    const firstTask = tour.sequence[0];
    const lastTask = tour.sequence[tour.sequence.length - 1];
    
    // Fly distance to the start of the tour, and return distance from the end of the tour
    const dist_outbound = this.distanceManhattan(currentPos, firstTask.target);
    const dist_return = this.distanceToNearestCharger(lastTask.target, p_base, chargingStations);
    
    // The tour cost already contains the internal kinetic flight and structural hovering
    return (MATH_CONSTANTS.BETA_FLY * MATH_CONSTANTS.GAMMA * (dist_outbound + dist_return) + tour.cost) * this.drainOf(drone);
  }

  /**
   * Equation 14 (Cluster variant): Verifies drone can execute the entire cluster sequentially
   */
  static is_cluster_feasible(drone: Agent, cluster: TaskCluster, e_req: number): boolean {
    // Payload capacity must cover *all* tasks within the cluster
    for (const task of cluster.tasks) {
      if (!drone.payload.includes(task.req_payload)) return false;
    }
    
    // Multi-task flight safety margin
    return this.batteryAllows(drone, e_req);
  }

  /**
   * Equation 16: Distance Cost (Normalized)
   * c_{dist} = ||p_i - p_k|| / D_{max}
   */
  static calculate_c_dist(drone: Agent, task: Task, D_max: number): number {
    const currentPos = this.getDroneCurrentPosition(drone);
    const dist = this.distanceEuclidean(currentPos, task.target);
    return dist / D_max;
  }

  /**
   * Equation 17 & 18: Battery Degradation Cost (Exponential Barrier)
   * c_{batt} = e^{-\lambda (b_i(t) - \delta_{safe})}
   */
  static calculate_c_batt(drone: Agent): number {
    const currentBattery = this.getDroneCurrentBattery(drone);
    const exponent = -MATH_CONSTANTS.LAMBDA_PEN * (currentBattery - MATH_CONSTANTS.DELTA_SAFE);
    return Math.exp(exponent);
  }

  /**
   * Equation 15: Final Cost Score
   * C_ik = (w_1 * c_dist + w_2 * c_batt) / pi_k^alpha
   * Note: Hungarian algorithm minimizes total cost. Higher priority tasks (higher pi_k)
   * must yield a lower assignment cost to be matched first. alpha < 1 softens this, so a drone
   * does not cross the warehouse for an urgent pallet while its neighbours wait (see PRIORITY_EXPONENT).
   */
  static calculate_C_ik(c_dist: number, c_batt: number, pi_k: number): number {
    return (MATH_CONSTANTS.W1 * c_dist + MATH_CONSTANTS.W2 * c_batt) / Math.pow(Math.max(0.01, pi_k), MATH_CONSTANTS.PRIORITY_EXPONENT);
  }

  /**
   * Build the Cost Matrix for the Hungarian Algorithm
   * Dimensions: N (Drones) x M (Tasks)
   * Rows = Drones
   * Cols = Tasks
   */
  static buildCostMatrix(drones: Agent[], tasks: Task[], p_base: Position3D, D_max: number, chargingStations: Position3D[] = []): number[][] {
    const OMEGA = 1e9; // 'Infinity' for infeasible assignments
    
    const matrix: number[][] = [];
    
    for (const drone of drones) {
      const row: number[] = [];
      for (const task of tasks) {
        const e_req = this.calculate_e_req(drone, task, p_base, chargingStations);
        
        if (!this.is_feasible(drone, task, e_req)) {
          row.push(OMEGA); // Hard mathematical penalty
        } else {
          const c_dist = this.calculate_c_dist(drone, task, D_max);
          const c_batt = this.calculate_c_batt(drone);
          const C_ik = this.calculate_C_ik(c_dist, c_batt, task.pi_k);
          row.push(C_ik);
        }
      }
      matrix.push(row);
    }
    
    return matrix;
  }
  
  /**
   * Execute Linear Assignment using Munkres (Hungarian)
   */
  static executeOptimalAllocation(drones: Agent[], tasks: Task[], p_base: Position3D, D_max: number, chargingStations: Position3D[] = []): { drone: Agent, task: Task, cost: number }[] {
      // 1. Build N x M matrix
      // Crucial detail: Munkres JS requires N <= M (more columns than rows to assign all rows)
      // If there are more drones than tasks, we need to balance it or pad it. Usually tasks >= drones in MAPF.
      
      const matrix = this.buildCostMatrix(drones, tasks, p_base, D_max, chargingStations);

      if (matrix.length === 0 || matrix[0].length === 0) return [];

      // 2. Solve Matrix - munkres-js natively pads rectangular matrices
      const indices = Munkres(matrix);
      
      const assignments: { drone: Agent, task: Task, cost: number }[] = [];
      
      for (const [r, c] of indices) {
          // If assigned to a dummy task (c >= tasks.length), skip.
          if (c < tasks.length) {
              const assignedCost = matrix[r][c];
              if (assignedCost < 1e8) { // Only assign if feasible (cost < OMEGA)
                  assignments.push({
                      drone: drones[r],
                      task: tasks[c],
                      cost: assignedCost
                  });
              }
          }
      }
      
      return assignments;
  }
  
  /**
   * One-to-one assignment by the given method. All methods use the same feasibility (Eq. 14), so a
   * drone never receives a task it cannot afford, and they differ only in how pairs are chosen:
   * - '1-to-1': Hungarian algorithm, minimum total C_ik;
   * - 'Greedy': repeatedly the cheapest remaining pair by C_ik;
   * - 'Nearest': drones in fleet order each take the nearest remaining feasible task (grid distance);
   * - 'Random': drones in fleet order each take a random remaining feasible task.
   */
  static executeOneToOneAllocation(method: AllocationMode, drones: Agent[], tasks: Task[], p_base: Position3D, D_max: number, chargingStations: Position3D[] = []): { drone: Agent, task: Task, cost: number }[] {
      if (method === '1-to-1' || method === 'Cluster') return this.executeOptimalAllocation(drones, tasks, p_base, D_max, chargingStations);
      const matrix = this.buildCostMatrix(drones, tasks, p_base, D_max, chargingStations);
      const feasible = (r: number, c: number) => matrix[r][c] < 1e8;
      const takenTasks = new Set<number>();
      const assignments: { drone: Agent, task: Task, cost: number }[] = [];
      const assign = (r: number, c: number) => {
          takenTasks.add(c);
          assignments.push({ drone: drones[r], task: tasks[c], cost: matrix[r][c] });
      };

      if (method === 'Greedy') {
          const pairs: [number, number][] = [];
          drones.forEach((_, r) => tasks.forEach((_, c) => { if (feasible(r, c)) pairs.push([r, c]); }));
          pairs.sort((a, b) => matrix[a[0]][a[1]] - matrix[b[0]][b[1]]);
          const takenDrones = new Set<number>();
          for (const [r, c] of pairs) {
              if (takenDrones.has(r) || takenTasks.has(c)) continue;
              takenDrones.add(r);
              assign(r, c);
          }
          return assignments;
      }

      drones.forEach((drone, r) => {
          const options = tasks.map((_, c) => c).filter(c => !takenTasks.has(c) && feasible(r, c));
          if (options.length === 0) return;
          if (method === 'Random') {
              assign(r, options[Math.floor(random() * options.length)]);
              return;
          }
          const from = this.getDroneCurrentPosition(drone);
          const nearest = options.reduce((best, c) =>
              this.distanceManhattan(from, tasks[c].target) < this.distanceManhattan(from, tasks[best].target) ? c : best);
          assign(r, nearest);
      });
      return assignments;
  }

  /**
   * Executed Linear Assignment for K-D Clusters using Munkres (Hungarian)
   */
  static buildClusterCostMatrix(drones: Agent[], clusters: TaskCluster[], p_base: Position3D, D_max: number, chargingStations: Position3D[] = []): number[][] {
    const OMEGA = 1e9;
    const matrix: number[][] = [];
    
    for (const drone of drones) {
      const row: number[] = [];
      for (const cluster of clusters) {
        const e_req = this.calculate_e_req_cluster(drone, cluster, p_base, chargingStations);
        
        if (!this.is_cluster_feasible(drone, cluster, e_req)) {
          row.push(OMEGA);
        } else {
          // Centroid distance used for Munkres geometrical bidding
          const currentPos = this.getDroneCurrentPosition(drone);
          const dist_to_centroid = this.distanceEuclidean(currentPos, cluster.centroid);
          const c_dist = dist_to_centroid / D_max;
          const c_batt = this.calculate_c_batt(drone);
          
          // Averaged Priority
          const avg_pi = cluster.tasks.reduce((sum, t) => sum + t.pi_k, 0) / cluster.tasks.length;
          const C_ik = this.calculate_C_ik(c_dist, c_batt, avg_pi);
          
          row.push(C_ik);
        }
      }
      matrix.push(row);
    }
    return matrix;
  }

  static executeClusterAllocation(drones: Agent[], clusters: TaskCluster[], p_base: Position3D, D_max: number, chargingStations: Position3D[] = []): { drone: Agent, cluster: TaskCluster, cost: number }[] {
      const matrix = this.buildClusterCostMatrix(drones, clusters, p_base, D_max, chargingStations);
      if (matrix.length === 0 || matrix[0].length === 0) return [];
      
      const indices = Munkres(matrix);
      const assignments: { drone: Agent, cluster: TaskCluster, cost: number }[] = [];
      
      for (const [r, c] of indices) {
          if (c < clusters.length) {
              const assignedCost = matrix[r][c];
              if (assignedCost < 1e8) {
                  // Fly the order the feasibility check was computed for
                  clusters[c].orderTourFrom(this.getDroneCurrentPosition(drones[r]), p_base);
                  assignments.push({ drone: drones[r], cluster: clusters[c], cost: assignedCost });
              }
          }
      }
      return assignments;
  }

  /**
   * Run automated tests to verify math formulas
   */
  static runVerification(): void {
      console.log("--- Running Math Verification (CostModel) ---");
      // Create Dummy Drone & Task
      const drone: Agent = {
          id: 'D0',
          name: 'Test Drone',
          color: '#ffffff',
          start: {x: 0, y: 0, z: 0},
          goal: {x: 0, y: 0, z: 0},
          path: [],
          status: 'IDLE',
          battery: 100,
          maxBattery: 100,
          payload: ['camera']
      };
      const task: Task = {
          id: 'T0',
          target: {x: 10, y: 0, z: 0},
          req_payload: 'camera',
          pi_k: 1.0,
          t_hover: 10,
          status: 'PENDING'
      };
      const p_base = {x: 0, y: 0, z: 0};
      
      const e_req = this.calculate_e_req(drone, task, p_base);
      console.log(`Eq 13 e_req: ${e_req.toFixed(2)} (Expected vs Paper Constants)`);
      
      const feasible = this.is_feasible(drone, task, e_req);
      console.log(`Eq 14 feasible: ${feasible}`);
      
      const c_dist = this.calculate_c_dist(drone, task, 100);
      console.log(`Eq 16 c_dist: ${c_dist.toFixed(4)}`);
      
      const c_batt = this.calculate_c_batt(drone);
      console.log(`Eq 17/18 c_batt: ${c_batt.toExponential(4)}`);
      
      const C_ik = this.calculate_C_ik(c_dist, c_batt, task.pi_k);
      console.log(`Eq 15 final C_ik: ${C_ik.toFixed(4)}`);
      console.log("------------------------------------------");
  }
}
