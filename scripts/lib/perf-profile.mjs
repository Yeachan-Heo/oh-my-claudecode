// Local performance diagnosis: profiling recipes and profile readers.
//
// Ported from loopx (Apache-2.0) to plain JavaScript:
//   loopx/control_plane/capabilities/performance_diagnosis.ts  (recipes)
//   loopx/control_plane/capabilities/performance_profile.ts    (readers)
//
// Nothing here spawns a process or touches the filesystem. planRecipe returns
// an argv array for the caller to run; summarizeProfile reads parsed JSON.

import { join } from 'node:path';
import { createRequire } from 'node:module';
const { maskSpecific } = createRequire(import.meta.url)('../provider/lib/redact.cjs');

export class PerformanceInputError extends Error {}

const TOOLS = ['pyinstrument', 'py-spy', 'memray', 'node-cpu', 'node-heap'];
const SPEEDSCOPE_SCHEMA = 'https://www.speedscope.app/file-format-schema.json';
const WORK_LIMIT = 2_000_000;
const DISPLAY_TEXT_LIMIT = 1_048_576;
const MAX_FRAMES = 100_000;
const MAX_PROFILES = 256;
const MAX_STACK = 1024;
const UNIT_SCALE_MS = { nanoseconds: 1e-6, microseconds: 1e-3, milliseconds: 1, seconds: 1000 };

const fail = (message) => {
  throw new PerformanceInputError(message);
};

function requireObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object`);
  return value;
}

function requireText(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    fail(`${label} must be nonempty text without NUL`);
  }
  return value;
}

function requireNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(`${label} must be finite and nonnegative`);
  }
  return value;
}

function requireArray(value, label) {
  if (!Array.isArray(value)) fail(`${label} must be an array`);
  return value;
}

/**
 * Plan a profiling run. Returns argv arrays and limits; the caller decides
 * whether to execute `profile_argv`.
 */
export function planRecipe({ tool, command, outputDirectory, platform }) {
  if (!TOOLS.includes(tool)) fail(`tool must be one of ${TOOLS.join(', ')}`);
  requireArray(command, 'command');
  if (!command.length) fail('command requires an executable');
  command.forEach((arg, index) => {
    if (typeof arg !== 'string' || arg.includes('\0')) fail(`command[${index}] must be a string without NUL`);
  });
  requireText(command[0], 'command executable');
  const output = requireText(outputDirectory, 'output_directory');
  requireText(platform, 'platform');

  const executable = command[0];
  const target = command.slice(1);
  if ((tool === 'pyinstrument' || tool === 'memray')
    && (!target.length || (target[0].startsWith('-') && target[0] !== '-m'))) {
    fail('this recipe requires a Python script or -m module target, without interpreter flags');
  }

  let argv;
  let artifact;
  let observes;
  let limits;
  switch (tool) {
    case 'pyinstrument':
      artifact = join(output, 'profile.speedscope.json');
      argv = [executable, '-m', 'pyinstrument', '-r', 'speedscope', '-o', artifact, ...target];
      observes = 'sampled Python wall time, including waits on the observed thread';
      limits = [
        'Other threads and subprocesses are not included; profile the owning process separately.',
        'Does not distinguish native CPU from blocked time.',
      ];
      break;
    case 'py-spy':
      artifact = join(output, 'profile.speedscope.json');
      argv = ['py-spy', 'record', '--format', 'speedscope', '--threads', '--idle', '-o', artifact, '--', ...command];
      observes = 'sampled Python thread stacks, including threads considered idle';
      limits = [
        'Idle-inclusive weights are thread observations, not process wall time or CPU utilization.',
        'Native stacks and child processes require a separately scoped capture.',
        'Profiler progress shares stdout with the target; capture the structured target output and its exit status separately.',
        platform === 'darwin'
          ? 'macOS requires process-inspection privileges; do not add sudo or weaken SIP automatically.'
          : 'Launching the target as a child avoids the usual Linux attach restriction; OS policy may still deny sampling.',
      ];
      break;
    case 'memray':
      artifact = join(output, 'allocations.bin');
      argv = [executable, '-m', 'memray', 'run', '--native', '-o', artifact, ...target];
      observes = 'Python and native allocation stacks';
      limits = [
        'Allocation instrumentation changes workload cost; read the capture with Memray\'s reporter, not this summarizer.',
        'Platform and allocator support must be checked locally.',
      ];
      break;
    default: {
      if (target.some((arg) => /^--(cpu|heap)-prof(?:$|[=-])/.test(arg))) {
        fail('target already contains profiling flags; use an uninstrumented baseline command');
      }
      const prefix = tool === 'node-cpu' ? 'cpu' : 'heap';
      const name = tool === 'node-cpu' ? 'profile.cpuprofile' : 'profile.heapprofile';
      artifact = join(output, name);
      argv = [executable, `--${prefix}-prof`, `--${prefix}-prof-dir=${output}`, `--${prefix}-prof-name=${name}`, ...target];
      observes = tool === 'node-cpu' ? 'V8 CPU stack samples in this Node process' : 'sampled V8 heap allocation stacks';
      limits = [
        'Does not profile Python, other processes, kernel IO, or all native allocations.',
        'Exit normally so Node can finish the profile; read heap profiles with the runtime heap viewer, not this summarizer.',
      ];
    }
  }

  return {
    schema_version: 'performance_diagnosis_plan_v0',
    status: 'planned',
    tool,
    baseline_argv: [...command],
    profile_argv: argv,
    artifact,
    observes,
    limits,
    execution_performed: false,
    tool_readiness_verified: false,
    shell: false,
    next_steps: [
      'Verify the tool version and that the target is yours; create a fresh output directory outside version control.',
      'Measure the unchanged baseline separately; run profile_argv as an argv array without a shell.',
      'Check the target exit status, read the profile back and confirm coverage.',
      'Rerun the original uninstrumented workload and its semantic checks before claiming an improvement.',
    ],
  };
}

function frameOf(value) {
  const raw = requireObject(value, 'frame');
  const frame = { name: requireText(raw.name, 'frame.name') };
  if (raw.file != null && raw.file !== '') frame.file = requireText(raw.file, 'frame.file');
  if (raw.line != null) frame.line = requireNumber(raw.line, 'frame.line');
  if (raw.column != null) frame.column = requireNumber(raw.column, 'frame.column');
  if (raw.scriptId != null) {
    if (typeof raw.scriptId !== 'string' && typeof raw.scriptId !== 'number') fail('frame.scriptId');
    frame.scriptId = String(raw.scriptId);
  }
  return frame;
}

/**
 * Summarize a Speedscope (sampled or evented) or V8 .cpuprofile object.
 * Each profile is read independently; self and inclusive hotspots are
 * separate rankings and must not be summed. Times are reported in ms.
 */
export function summarizeProfile(profile, { top = 15 } = {}) {
  requireObject(profile, 'profile');
  if (!Number.isInteger(top) || top < 1 || top > 50) fail('top must be an integer from 1 to 50');

  // A byte limit cannot bound deep stacks, event intervals or shared-frame
  // expansion, so the whole request is charged before the work is done.
  let workRemaining = WORK_LIMIT;
  const consume = (units) => {
    workRemaining -= units;
    if (workRemaining < 0) {
      fail('profile analysis work limit exceeded; select a shorter capture, fewer profiles or shallower stacks');
    }
  };
  const frameRecords = (value) => {
    const records = requireArray(value, 'frames');
    if (!records.length || records.length > MAX_FRAMES) fail(`profile requires 1..${MAX_FRAMES} frames`);
    consume(records.length);
    return records;
  };

  // Shared frames repeat in every profile and ranking; bound the display text
  // so the summary is rejected explicitly rather than truncated silently.
  let displayedCharacters = 0;
  const reserveText = (value) => {
    displayedCharacters += value.length;
    if (displayedCharacters > DISPLAY_TEXT_LIMIT) {
      fail('profile summary text exceeds 1 Mi characters; select fewer profiles or a smaller top count');
    }
  };

  const summarize = (name, frames, unit, build) => {
    reserveText(name);
    const scale = UNIT_SCALE_MS[unit];
    if (scale === undefined) fail(`unsupported time unit: ${unit}`);
    consume(frames.length);
    const observations = frames.map((frame) => ({ frame, self: 0, inclusive: 0 }));
    let weightTotal = 0;
    let observationCount = 0;
    let stackWeight = 0;
    build((stack, weight, count = 1) => {
      consume(1 + stack.length);
      if (stack.length > MAX_STACK) fail(`profile stack exceeds ${MAX_STACK} frames`);
      for (const id of stack) {
        if (!Number.isInteger(id) || id < 0 || id >= frames.length) fail('unknown frame reference');
      }
      const ms = requireNumber(weight, 'sample weight') * scale;
      weightTotal += ms;
      observationCount += count;
      if (!stack.length) return;
      stackWeight += ms;
      observations[stack.at(-1)].self += ms;
      // A recursive frame is one observation of that stack, not many.
      for (const id of new Set(stack)) observations[id].inclusive += ms;
    });
    if (!observationCount || !weightTotal) fail('profile contains no positive-duration observations');
    if (!Number.isFinite(weightTotal)) fail('profile time overflows finite milliseconds');

    const rows = (kind) => observations
      .filter((row) => row[kind] > 0)
      .sort((a, b) => b[kind] - a[kind])
      .slice(0, top)
      .map((row) => {
        reserveText(row.frame.name);
        reserveText(row.frame.file ?? '');
        return { ...row.frame, self_ms: row.self, inclusive_ms: row.inclusive };
      });
    return {
      name,
      observations: observationCount,
      observed_weight_ms: weightTotal,
      stack_weight_ms: stackWeight,
      self_hotspots: rows('self'),
      inclusive_hotspots: rows('inclusive'),
    };
  };

  let format;
  let profiles;
  if (profile.$schema === SPEEDSCOPE_SCHEMA) {
    format = 'speedscope';
    const frames = frameRecords(requireObject(profile.shared, 'shared').frames).map(frameOf);
    const records = requireArray(profile.profiles, 'profiles');
    if (!records.length || records.length > MAX_PROFILES) fail(`profile requires 1..${MAX_PROFILES} independent profiles`);
    profiles = records.map((record, index) => {
      const item = requireObject(record, 'profile record');
      const start = requireNumber(item.startValue, 'startValue');
      const end = requireNumber(item.endValue, 'endValue');
      if (end < start) fail('profile end precedes start');
      const name = typeof item.name === 'string' ? item.name : `profile-${index}`;
      return summarize(name, frames, requireText(item.unit, 'unit'), (add) => {
        if (item.type === 'sampled') {
          const samples = requireArray(item.samples, 'samples');
          const weights = item.weights === undefined ? null : requireArray(item.weights, 'weights');
          if (weights !== null && samples.length !== weights.length) fail('sample/weight counts differ');
          let total = 0;
          samples.forEach((sample, i) => {
            const weight = weights === null ? 1 : requireNumber(weights[i], 'weight');
            total += weight;
            add(requireArray(sample, 'stack'), weight);
          });
          if (total > end - start + Math.max(1e-9, (end - start) * 1e-6)) {
            fail('sample weights exceed declared duration');
          }
        } else if (item.type === 'evented') {
          const stack = [];
          let previous = start;
          for (const value of requireArray(item.events, 'events')) {
            consume(1);
            const event = requireObject(value, 'event');
            const at = requireNumber(event.at, 'event.at');
            if (at < previous || at > end) fail('events must be ordered within the declared interval');
            if (at > previous) add(stack, at - previous);
            const id = requireNumber(event.frame, 'event.frame');
            if (!Number.isInteger(id) || id >= frames.length) fail('unknown event frame');
            if (event.type === 'O') stack.push(id);
            else if (event.type === 'C' && stack.at(-1) === id) stack.pop();
            else fail('unbalanced or unsupported profile event');
            if (stack.length > MAX_STACK) fail(`profile stack exceeds ${MAX_STACK} frames`);
            previous = at;
          }
          if (stack.length) fail('profile ends with an unclosed stack');
          if (end > previous) add([], end - previous);
        } else {
          fail('unsupported speedscope profile type');
        }
      });
    });
  } else if (Array.isArray(profile.nodes) && Array.isArray(profile.samples)) {
    format = 'v8-cpu';
    const nodes = frameRecords(profile.nodes).map((value) => requireObject(value, 'node'));
    // Node ids map to array indexes; parents and samples use those indexes.
    const ids = new Map();
    nodes.forEach((node, index) => {
      const id = requireNumber(node.id, 'node.id');
      if (!Number.isInteger(id) || ids.has(id)) fail('invalid or duplicate node id');
      ids.set(id, index);
    });
    const parents = new Map();
    nodes.forEach((node, parent) => {
      const children = requireArray(node.children ?? [], 'children');
      consume(children.length);
      for (const childId of children) {
        const child = ids.get(childId);
        if (child === undefined || parents.has(child)) fail('unknown or multiply-parented V8 node');
        parents.set(child, parent);
      }
    });
    const frameIds = new Map();
    const frames = [];
    const nodeFrames = nodes.map((node) => {
      const call = requireObject(node.callFrame, 'callFrame');
      const frame = frameOf({
        name: call.functionName || '(anonymous)',
        file: call.url || undefined,
        line: typeof call.lineNumber === 'number' && call.lineNumber >= 0 ? call.lineNumber + 1 : undefined,
        column: typeof call.columnNumber === 'number' && call.columnNumber >= 0 ? call.columnNumber + 1 : undefined,
        scriptId: call.scriptId,
      });
      const key = JSON.stringify([
        frame.name,
        frame.file ?? null,
        frame.line ?? null,
        frame.column ?? null,
        frame.scriptId ?? null,
      ]);
      let id = frameIds.get(key);
      if (id === undefined) {
        id = frames.length;
        frameIds.set(key, id);
        frames.push(frame);
      }
      return id;
    });
    const samples = profile.samples;
    const deltas = requireArray(profile.timeDeltas, 'timeDeltas');
    if (samples.length !== deltas.length) fail('sample/timeDelta counts differ');
    const start = requireNumber(profile.startTime, 'startTime');
    const end = requireNumber(profile.endTime, 'endTime');
    if (end < start) fail('profile end precedes start');
    profiles = [summarize('V8 CPU', frames, 'microseconds', (add) => {
      // Repeated leaves are aggregated first, then each distinct call chain
      // is expanded once instead of once per sample.
      consume(samples.length);
      // timeDeltas[i] is the gap from the previous timestamp to sample i. Raw timestamps are accumulated first; V8 and
      // `node --cpu-prof` can emit a negative gap when samples are recorded out of order, so only the projected clock
      // never moves back (as speedscope reads them).
      const rawTimes = new Array(samples.length);
      let raw = start;
      deltas.forEach((delta, i) => {
        if (typeof delta !== 'number' || !Number.isFinite(delta)) fail('timeDelta must be finite');
        raw += delta;
        rawTimes[i] = raw;
      });
      let previous = start;
      const times = rawTimes.map((time) => {
        previous = Math.max(previous, time);
        return previous;
      });
      if (previous > end + Math.max(1, (end - start) * 1e-6)) fail('V8 samples exceed declared duration');
      // As Chrome DevTools does, a sample is charged the time until the next sample; the last one runs to endTime.
      const leaves = new Map();
      samples.forEach((id, i) => {
        const leaf = ids.get(id);
        if (leaf === undefined) fail('unknown V8 sample node');
        const next = i + 1 < times.length ? times[i + 1] : end;
        const weight = Math.max(0, next - times[i]);
        const existing = leaves.get(leaf);
        if (existing) {
          existing.weight += weight;
          existing.count += 1;
        } else {
          leaves.set(leaf, { weight, count: 1 });
        }
      });
      for (const [leaf, { weight, count }] of leaves) {
        let current = leaf;
        const stack = [];
        const visited = new Set();
        while (current !== undefined) {
          consume(1);
          if (visited.has(current) || stack.length >= MAX_STACK) fail('cyclic or overdeep V8 stack');
          visited.add(current);
          stack.push(current);
          current = parents.get(current);
        }
        add(stack.reverse().map((node) => nodeFrames[node]), weight, count);
      }
    })];
  } else {
    fail('unsupported profile: expected Speedscope or V8 CPU JSON');
  }

  return {
    schema_version: 'performance_diagnosis_observation_v0',
    status: 'observed',
    format,
    profiles,
    interpretation: 'Weights describe recorded stack observations, not benchmark latency or a proven root cause. Profiles may overlap; do not sum inclusive rows.',
    root_cause_proven: false,
  };
}

// Heap snapshots (V8 .heapsnapshot). The layout comes from snapshot.meta, so
// field offsets are looked up by name, never assumed. The whole file is parsed
// into memory; the caller enforces the size limit before reading.

const HEAP_CLASS_TYPES = new Set(['object', 'closure']);
const RETAINER_DEPTH = 6;
const ZERO_TOTAL = Object.freeze({ count: 0, size: 0 });

function metaIndex(fields, name) {
  const index = fields.indexOf(name);
  if (index < 0) fail(`not a V8 heap snapshot: meta lacks ${name}`);
  return index;
}

function parseHeapGraph(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    fail('not a V8 heap snapshot: file is not valid JSON');
  }
  const meta = json?.snapshot?.meta;
  if (!meta || typeof meta !== 'object' || !Array.isArray(json.nodes) || !Array.isArray(json.edges)
    || !Array.isArray(json.strings)) {
    fail('not a V8 heap snapshot: missing snapshot.meta, nodes, edges or strings');
  }
  const { node_fields: nodeFields, edge_fields: edgeFields } = meta;
  const nodeTypes = meta.node_types?.[0];
  const edgeTypes = meta.edge_types?.[0];
  if (!Array.isArray(nodeFields) || !Array.isArray(edgeFields)
    || !Array.isArray(nodeTypes) || !Array.isArray(edgeTypes)) {
    fail('not a V8 heap snapshot: meta lacks field or type lists');
  }
  const graph = {
    nodes: json.nodes,
    edges: json.edges,
    strings: json.strings,
    nodeTypes,
    edgeTypes,
    nf: nodeFields.length,
    ef: edgeFields.length,
    iType: metaIndex(nodeFields, 'type'),
    iName: metaIndex(nodeFields, 'name'),
    iSize: metaIndex(nodeFields, 'self_size'),
    iEdgeCount: metaIndex(nodeFields, 'edge_count'),
    eType: metaIndex(edgeFields, 'type'),
    eName: metaIndex(edgeFields, 'name_or_index'),
    eTo: metaIndex(edgeFields, 'to_node'),
    nodeCount: 0,
    edgeCount: 0,
  };
  if (json.nodes.length % graph.nf || json.edges.length % graph.ef) {
    fail('heap snapshot is malformed: array lengths do not match meta');
  }
  graph.nodeCount = json.nodes.length / graph.nf;
  graph.edgeCount = json.edges.length / graph.ef;
  let declared = 0;
  for (let i = 0; i < graph.nodeCount; i++) declared += json.nodes[i * graph.nf + graph.iEdgeCount];
  if (declared !== graph.edgeCount) fail('heap snapshot is malformed: edge_count does not match edges');
  return graph;
}

const nodeTypeName = (graph, i) => graph.nodeTypes[graph.nodes[i * graph.nf + graph.iType]];
// V8 stores an empty name for anonymous closures; label them so rows and --retainers can name them.
const nodeName = (graph, i) => {
  const name = String(graph.strings[graph.nodes[i * graph.nf + graph.iName]]);
  return name === '' && nodeTypeName(graph, i) === 'closure' ? '(anonymous)' : name;
};
const nodeSize = (graph, i) => graph.nodes[i * graph.nf + graph.iSize];
const edgeTypeName = (graph, flat) => graph.edgeTypes[graph.edges[flat * graph.ef + graph.eType]];

function edgeLabel(graph, flat) {
  const type = edgeTypeName(graph, flat);
  const raw = graph.edges[flat * graph.ef + graph.eName];
  // element and hidden edges store a numeric index, not a string.
  const name = type === 'element' || type === 'hidden' ? `[${raw}]` : String(graph.strings[raw]);
  return `${type}:${name}`;
}

function classTotals(graph) {
  const totals = new Map();
  for (let i = 0; i < graph.nodeCount; i++) {
    if (!HEAP_CLASS_TYPES.has(nodeTypeName(graph, i))) continue;
    const name = nodeName(graph, i);
    const row = totals.get(name) ?? { count: 0, size: 0 };
    row.count += 1;
    row.size += nodeSize(graph, i);
    totals.set(name, row);
  }
  return totals;
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function singleRows(totals, top) {
  return [...totals]
    .map(([name, row]) => ({ name, count: row.count, selfSize: row.size }))
    .sort((a, b) => b.selfSize - a.selfSize || byText(a.name, b.name))
    .slice(0, top);
}

function diffRows(before, after, top) {
  const names = new Set([...before.keys(), ...after.keys()]);
  const rows = [...names].map((name) => {
    const b = before.get(name) ?? ZERO_TOTAL;
    const a = after.get(name) ?? ZERO_TOTAL;
    return {
      name,
      countDelta: a.count - b.count,
      sizeDelta: a.size - b.size,
      countBefore: b.count,
      countAfter: a.count,
    };
  });
  return rows
    .sort((a, b) => b.countDelta - a.countDelta || b.sizeDelta - a.sizeDelta || byText(a.name, b.name))
    .slice(0, top);
}

/**
 * Per-class rows. One snapshot: count and self size. Two snapshots (before,
 * after): growth between them, largest count increase first.
 * Each source is a function that returns one snapshot's text. Sources are read
 * in turn and reduced to class totals, so a text is unreferenced before the next
 * one is read.
 */
export function summarizeHeap(sources, { top = 15 } = {}) {
  if (!Number.isInteger(top) || top < 1 || top > 50) fail('top must be an integer from 1 to 50');
  if (!Array.isArray(sources) || sources.length < 1 || sources.length > 2) fail('heap needs one or two snapshots');
  const totals = sources.map((source) => classTotals(parseHeapGraph(source())));
  if (totals.length === 1) return singleRows(totals[0], top);
  return diffRows(totals[0], totals[1], top);
}

// Reverse index of strong edges: head[node] starts a list of edges that point
// at node, and from[flat] is the node holding that edge. Weak edges do not keep
// an object alive, so they are left out.
function retainerIndex(graph) {
  const head = new Int32Array(graph.nodeCount).fill(-1);
  const next = new Int32Array(graph.edgeCount);
  const from = new Int32Array(graph.edgeCount);
  let flat = 0;
  for (let i = 0; i < graph.nodeCount; i++) {
    const count = graph.nodes[i * graph.nf + graph.iEdgeCount];
    for (let k = 0; k < count; k++, flat++) {
      if (edgeTypeName(graph, flat) === 'weak') continue;
      const to = graph.edges[flat * graph.ef + graph.eTo] / graph.nf;
      if (!Number.isInteger(to) || to < 0 || to >= graph.nodeCount) {
        fail('heap snapshot is malformed: edge target out of range');
      }
      from[flat] = i;
      next[flat] = head[to];
      head[to] = flat;
    }
  }
  return { head, next, from };
}

function retainerCount(index, node) {
  let count = 0;
  for (let flat = index.head[node]; flat !== -1; flat = index.next[flat]) count += 1;
  return count;
}

// Breadth-first search from the instance toward a synthetic root (GC roots),
// so the first chain found is a shortest one. The search stops at `depth` hops.
// Stopped without a root, the chain ends at the depth-limit node with the most
// retainers. A search that runs out of nodes ends at the deepest node reached.
function retainerChain(graph, index, target, depth) {
  const toward = new Map([[target, null]]); // node -> { child, label } toward the target
  const hops = new Map([[target, 0]]);
  const queue = [target];
  let root;
  let deepest = target;
  let frontier;
  let frontierRetainers = -1;
  search: for (let next = 0; next < queue.length; next++) {
    const node = queue[next];
    for (let flat = index.head[node]; flat !== -1; flat = index.next[flat]) {
      const parent = index.from[flat];
      if (toward.has(parent)) continue;
      const distance = hops.get(node) + 1;
      toward.set(parent, { child: node, label: edgeLabel(graph, flat) });
      if (nodeTypeName(graph, parent) === 'synthetic') {
        root = parent;
        break search;
      }
      if (distance < depth) {
        hops.set(parent, distance);
        queue.push(parent);
        deepest = parent;
      } else {
        const retainers = retainerCount(index, parent);
        if (retainers > frontierRetainers) {
          frontier = parent;
          frontierRetainers = retainers;
        }
      }
    }
  }
  const chain = [];
  let node = root ?? frontier ?? deepest;
  while (node !== target) {
    const step = toward.get(node);
    chain.push({ name: nodeName(graph, node), edge: step.label });
    node = step.child;
  }
  chain.push({ name: nodeName(graph, target) });
  let end = 'no_strong_retainer';
  if (root !== undefined) end = 'root';
  else if (frontier !== undefined) end = 'depth_limit';
  return { chain, end };
}

/**
 * Retainer chains for the first three instances of `className`, root-first.
 * Each entry except the last carries `edge`, the edge from it to the next entry.
 * `end` is root, depth_limit (no root within `depth` hops; chain is partial) or
 * no_strong_retainer (only weak edges or no edges reach the instance).
 */
export function retainerReport(text, className, { depth = RETAINER_DEPTH } = {}) {
  requireText(className, 'class');
  if (!Number.isInteger(depth) || depth < 1) fail('depth must be a positive integer');
  const graph = parseHeapGraph(text);
  const index = retainerIndex(graph);
  const samples = [];
  for (let i = 0; i < graph.nodeCount && samples.length < 3; i++) {
    if (HEAP_CLASS_TYPES.has(nodeTypeName(graph, i)) && nodeName(graph, i) === className) {
      samples.push(retainerChain(graph, index, i, depth));
    }
  }
  return { class: className, samples };
}

const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const SEPARATOR_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const DISPLAY_TEXT_CAP = 200;

/**
 * Masks credential-shaped values in a heap snapshot string with the patterns of
 * scripts/provider/lib/redact.cjs. Two variants are masked: first with control
 * characters and U+2028/U+2029 turned into spaces (and invisible characters removed),
 * so a token that ends at a separator still ends at a word boundary; then with all of
 * them removed, so one inside a token cannot split it. When only one variant holds a
 * credential, its masked form is used. When both do and their masked forms show different
 * characters, the name is replaced whole, since neither form alone is known to hide the
 * credential. Forms that differ only in whitespace (a separator became a space in one of
 * them) show the same characters and the first is used. Text without a credential shape
 * is returned unchanged.
 */
function maskHeapText(value) {
  const raw = String(value);
  const variants = [raw.replace(SEPARATOR_TEXT, ' ').replace(UNSAFE_TEXT, ''), raw.replace(UNSAFE_TEXT, '')];
  const changed = variants.map((plain) => ({ plain, masked: maskSpecific(plain) })).filter((v) => v.masked !== v.plain);
  if (changed.length === 0) return raw;
  if (changed.length === 1) return changed[0].masked;
  const [first, second] = changed;
  return first.masked.replace(/\s/g, '') === second.masked.replace(/\s/g, '') ? first.masked : '[REDACTED]';
}

/**
 * Makes a name from a heap snapshot safe for text output: credential-shaped values
 * are masked first, then control and bidi characters are escaped, then the result is capped.
 * Snapshot strings can come from untrusted code, so they are never printed raw.
 */
function printableName(value) {
  const escaped = maskHeapText(value).replace(UNSAFE_TEXT, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return escaped.length > DISPLAY_TEXT_CAP ? `${escaped.slice(0, DISPLAY_TEXT_CAP)}...` : escaped;
}

/** The --json result with the masking of text output applied to every string in it. */
export function maskHeapResult(value) {
  if (typeof value === 'string') return maskHeapText(value);
  if (Array.isArray(value)) return value.map(maskHeapResult);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskHeapResult(item)]));
  }
  return value;
}

function formatTable(header, rows) {
  const table = [header, ...rows];
  const widths = header.map((_, column) => Math.max(...table.map((row) => row[column].length)));
  return table.map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd()).join('\n');
}

/** Human-readable text for the result of summarizeHeap or retainerReport. */
export function formatHeapText(result) {
  if (!Array.isArray(result)) {
    if (!result.samples.length) return `no object or closure named ${result.class}\n`;
    return `${result.samples.map(({ chain, end }) => {
      const path = chain.map((entry) => (entry.edge === undefined ? printableName(entry.name) : `${printableName(entry.name)} --${printableName(entry.edge)}-->`));
      return `${path.join(' ')}  [end: ${end}]`;
    }).join('\n')}\n`;
  }
  if (!result.length) return 'no object or closure classes\n';
  if ('countDelta' in result[0]) {
    return `${formatTable(
      ['countDelta', 'sizeDelta', 'name'],
      result.map((row) => [String(row.countDelta), String(row.sizeDelta), printableName(row.name)]),
    )}\n`;
  }
  return `${formatTable(
    ['count', 'selfSize', 'name'],
    result.map((row) => [String(row.count), String(row.selfSize), printableName(row.name)]),
  )}\n`;
}
