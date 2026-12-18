# UAV Warehouse Simulator

This repository contains the simulator and benchmark used in the paper *Energy-Aware Task Allocation and Conflict-Free Path Planning for Drone Swarms in Warehouse Inventory Inspection* (under review). It models a swarm of indoor drones that inspect warehouse pallets in a discrete 3D voxel grid, shared with autonomous forklifts on known routes, and it plans the whole mission centrally.

![Problem overview: drones, pallets, forklift lanes and chargers in the warehouse, and the three challenges (drone conflicts, moving forklifts, battery and chargers)](docs/problem_overview.png)

The simulator has two entry points. A browser interface (React and Three.js) runs a mission, replays it step by step and shows every drone path, battery level and incident. A command-line benchmark runs seeded experiments and writes the results as CSV files with paired statistical tests.

| $N = 16$ | $N = 32$ | $N = 64$ |
|:---:|:---:|:---:|
| ![Mission playback in the 16 x 16 warehouse](docs/warehouse_16.gif) | ![Mission playback in the 32 x 32 warehouse](docs/warehouse_32.gif) | ![Mission playback in the 64 x 64 warehouse](docs/warehouse_64.gif) |

Mission playback in the three warehouse sizes of the experiments. A pallet turns green when a drone has read it.

## Implemented Methods

![Solution overview: the planning loop (task allocation, charging, leg planning, mission update) around a shared space-time reservation table](docs/solution_overview.png)

- **Warehouse model.** A voxel grid of $N \times N$ floor cells with racks of up to 8 pallet levels, camera and RFID pallets with random priorities, a dock in one corner and forklifts that loop along their lanes. See [`classes/World.ts`](classes/World.ts) and [`classes/WorldGenerator.ts`](classes/WorldGenerator.ts).
- **Task allocation.** The Hungarian algorithm over a priority-weighted cost of distance and battery level, after an energy check that admits a task only if the drone can still reach a charger with a safety margin. The baselines are greedy matching over the same cost, the nearest feasible pallet and a random feasible pallet. See [`classes/CostModel.ts`](classes/CostModel.ts).
- **Cluster allocation.** Nearby pallets are grouped with a k-d tree, and one drone inspects a group in a single ordered tour (exact for up to six pallets, nearest neighbor beyond). See [`classes/TaskCluster.ts`](classes/TaskCluster.ts) and [`utils/KDTree.ts`](utils/KDTree.ts).
- **Charging.** The dock charges any number of drones, and each charging station holds one drone at a time at a finite charge rate. A drone books a station slot before it leaves. Stations can be placed to cover every pallet for a given battery.
- **Space-time path planning.** A* over the six face moves and waiting, against a reservation table of vertices and edges that holds the forklift routes before planning starts. Four planners are available: Naive (avoids only the forklifts), Cooperative A*, Energy Saver (Cooperative A* with an energy cost) and windowed Conflict-Based Search (CBS). See [`classes/PathPlanner.ts`](classes/PathPlanner.ts) and [`classes/CBSPlanner.ts`](classes/CBSPlanner.ts).
- **Mission loop.** The planner advances the mission in planning cycles. Each cycle plans the next leg of the drones whose clocks lie within a small window of the earliest one, then assigns new tasks to the idle drones among them. See [`classes/SimulationManager.ts`](classes/SimulationManager.ts).
- **Validation.** After planning, the simulator replays the battery of every drone along its path and checks every pair of paths for drone-drone and drone-forklift collisions. See [`classes/Drone.ts`](classes/Drone.ts) and [`classes/SimulationManager.ts`](classes/SimulationManager.ts).

## Installation

The code requires Node.js 22 or later.

```bash
npm install
```

## Interactive Simulator

```bash
npm run dev
```

![Simulator interface during a mission in the 16 x 16 warehouse with 8 drones and 2 forklifts](docs/simulator_interface.jpg)

This starts a local Vite server. The control panel sets the warehouse size, the swarm, the planner, the allocation mode and the battery settings, and it plays back the planned mission.

## Reproducing the Experiments

All results in the paper come from the headless benchmark. It runs the same planner as the browser interface in Node.js, with no browser and no rendering, and it needs only `npm install`. The interface was used only for the figures.

Each experiment has a preset. The paper presets run the three warehouses ($N = 16$, 32 and 64) with 2, 4, 8, 16 and 32 drones, 20 repetitions and full coverage (every pallet inspected). The variants inside a preset share the scenario seeds, so they plan on the same warehouses (paired comparisons), and the same command gives the same missions.

These are the commands behind each result in the paper:

| Result | Command |
|---|---|
| E1, allocation, with return to the dock | `npm run bench -- --preset e1 --workers auto` |
| E1, allocation, without return | `npm run bench -- --preset e1 --no-return --workers auto` |
| E1, fixed recharge threshold $\theta$ instead of the energy check | `npm run bench -- --preset e1 --alloc 1-to-1 --no-return --recharge-threshold 30 --workers auto` (repeated with 20, 40 and 50) |
| E1, fleet with split sensors | `npm run bench -- --preset e1 --alloc 1-to-1 --sensor-split --workers auto` (repeated with `--no-return`) |
| E2, clusters, with return | `npm run bench -- --preset e2 --workers auto` |
| E2, clusters, without return | `npm run bench -- --preset e2 --no-return --workers auto` |
| E2, taller racks | `npm run bench -- --preset e2 --alloc 1-to-1,Cluster --cluster-radius 5 --cluster-size 3 --drones 8 --rack-levels 8,12,16 --runs 10 --workers auto` |
| E3, charging stations | `npm run bench -- --preset e3 --workers auto` |
| E4, path planners | `npm run bench -- --preset e4 --workers 1` |
| E5, planning time | planning-time columns of the E4 runs |

`--workers auto` spreads the runs over the CPU cores. The mission results do not depend on the number of workers. E4 measures planning time, so it runs on one worker, which keeps other runs from inflating the times. Add `--out <folder>` to choose the output folder.

Each run writes four files to `bench-results/<preset>-<timestamp>/` (or to `--out`):

- `runs.csv`, one row per mission (makespan, energy, pallets read, collisions, lost drones, planning time and cycles, CBS nodes and fallbacks)
- `summary.csv`, means and spreads per scenario and variant
- `tests.csv`, paired Wilcoxon signed-rank tests between the variants
- `summary.json`, the plan and the summary in one file

`npm run bench -- --help` lists every option, and [`documentation/benchmark.md`](documentation/benchmark.md) describes the presets and the metrics. A smoke test of a few seconds is `npm run bench -- --preset quick`.

## Tests

```bash
npm test
```

## Repository Structure

| Path | Content |
|---|---|
| [`classes/`](classes) | simulation core (world, drones, missions, allocation, planners) |
| [`bench/`](bench) | benchmark command line, presets, metrics and statistical tests |
| [`components/`](components) | browser interface |
| [`utils/`](utils) | k-d tree and other helpers |
| [`tests/`](tests) | unit and regression tests |
| [`documentation/`](documentation) | detailed description of the model and the implementation |
| [`SimulationConfig.ts`](SimulationConfig.ts) | default parameters (energy, battery, margins, planning window) |

## Documentation

- [`overview.md`](documentation/overview.md): scope and research framing
- [`architecture.md`](documentation/architecture.md): software architecture and execution flow
- [`simulation.md`](documentation/simulation.md): world model and warehouse generation
- [`task_allocation.md`](documentation/task_allocation.md): cost model, energy check and assignment
- [`path_planning.md`](documentation/path_planning.md): planners and reservation table
- [`agent_model.md`](documentation/agent_model.md): drone state, missions and battery
- [`control_and_execution.md`](documentation/control_and_execution.md): planning cycles, playback and incident checks
- [`benchmark.md`](documentation/benchmark.md): benchmark presets, metrics and outputs
- [`limitations.md`](documentation/limitations.md): known limitations and future work

## Limitations

The model is discrete. Drones move one cell per step without flight dynamics, and the energy per move does not depend on speed or payload. The forklift routes are known in advance, and the mission is planned before execution without online replanning. Prioritized planning is incomplete, so the absence of collisions and empty batteries is checked after planning. See [`documentation/limitations.md`](documentation/limitations.md) for details.
