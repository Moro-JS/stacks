// A small Prometheus registry: counters, gauges and histograms with labels, and the text
// exposition format (version 0.0.4). No dependencies; one registry per module instance, so
// nothing is shared between stacks started in one process.

export type Labels = Readonly<Record<string, string>>;

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function isMetricName(name: string): boolean {
  return METRIC_NAME.test(name);
}

export function isLabelName(name: string): boolean {
  return LABEL_NAME.test(name) && !name.startsWith('__');
}

const escapeLabel = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
const escapeHelp = (value: string): string => value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');

export function formatValue(value: number): string {
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  if (Number.isNaN(value)) return 'NaN';
  return String(value);
}

function renderLabels(constant: Labels, own: Labels, extra?: [string, string]): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(constant)) parts.push(`${k}="${escapeLabel(v)}"`);
  for (const [k, v] of Object.entries(own)) parts.push(`${k}="${escapeLabel(v)}"`);
  if (extra) parts.push(`${extra[0]}="${escapeLabel(extra[1])}"`);
  return parts.length === 0 ? '' : `{${parts.join(',')}}`;
}

interface Metric {
  readonly name: string;
  render(constant: Labels): string[];
}

/** The key a label set is stored under. */
const keyOf = (labelNames: readonly string[], labels: Labels): string =>
  labelNames.map(n => labels[n] ?? '').join('\0');

abstract class Series<V> {
  protected readonly series = new Map<string, { labels: Labels; value: V }>();
  constructor(
    readonly name: string,
    protected readonly help: string,
    protected readonly labelNames: readonly string[],
    private readonly type: string
  ) {}

  protected header(): string[] {
    return [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} ${this.type}`];
  }

  protected entry(labels: Labels, init: () => V): { labels: Labels; value: V } {
    const key = keyOf(this.labelNames, labels);
    let found = this.series.get(key);
    if (!found) {
      const own: Record<string, string> = {};
      for (const n of this.labelNames) own[n] = labels[n] ?? '';
      found = { labels: own, value: init() };
      this.series.set(key, found);
    }
    return found;
  }

  /** How many distinct label sets exist; used to bound cardinality. */
  get size(): number {
    return this.series.size;
  }

  has(labels: Labels): boolean {
    return this.series.has(keyOf(this.labelNames, labels));
  }
}

export class Counter extends Series<{ n: number }> implements Metric {
  constructor(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
    private readonly collect?: (counter: Counter) => void
  ) {
    super(name, help, labelNames, 'counter');
  }
  inc(labels: Labels = {}, by = 1): void {
    this.entry(labels, () => ({ n: 0 })).value.n += by;
  }
  /** Sets the value of a counter whose total is kept elsewhere (CPU seconds). */
  setTotal(value: number, labels: Labels = {}): void {
    this.entry(labels, () => ({ n: 0 })).value.n = value;
  }
  render(constant: Labels): string[] {
    this.collect?.(this);
    const lines = this.header();
    for (const { labels, value } of this.series.values()) {
      lines.push(`${this.name}${renderLabels(constant, labels)} ${formatValue(value.n)}`);
    }
    return lines;
  }
}

export class Gauge extends Series<{ n: number }> implements Metric {
  constructor(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
    private readonly collect?: (gauge: Gauge) => void
  ) {
    super(name, help, labelNames, 'gauge');
  }
  set(value: number, labels: Labels = {}): void {
    this.entry(labels, () => ({ n: 0 })).value.n = value;
  }
  add(by: number, labels: Labels = {}): void {
    this.entry(labels, () => ({ n: 0 })).value.n += by;
  }
  render(constant: Labels): string[] {
    this.collect?.(this);
    const lines = this.header();
    for (const { labels, value } of this.series.values()) {
      lines.push(`${this.name}${renderLabels(constant, labels)} ${formatValue(value.n)}`);
    }
    return lines;
  }
}

interface HistogramValue {
  counts: number[];
  sum: number;
  count: number;
}

export class Histogram extends Series<HistogramValue> implements Metric {
  constructor(
    name: string,
    help: string,
    labelNames: readonly string[],
    private readonly buckets: readonly number[]
  ) {
    super(name, help, labelNames, 'histogram');
  }
  observe(value: number, labels: Labels = {}): void {
    const s = this.entry(labels, () => ({
      counts: new Array<number>(this.buckets.length).fill(0),
      sum: 0,
      count: 0,
    })).value;
    s.sum += value;
    s.count += 1;
    for (let i = 0; i < this.buckets.length; i++) {
      if (value <= this.buckets[i]!) {
        s.counts[i]! += 1;
        break;
      }
    }
  }
  render(constant: Labels): string[] {
    const lines = this.header();
    for (const { labels, value } of this.series.values()) {
      let cumulative = 0;
      for (let i = 0; i < this.buckets.length; i++) {
        cumulative += value.counts[i]!;
        const le = formatValue(this.buckets[i]!);
        lines.push(
          `${this.name}_bucket${renderLabels(constant, labels, ['le', le])} ${cumulative}`
        );
      }
      lines.push(
        `${this.name}_bucket${renderLabels(constant, labels, ['le', '+Inf'])} ${value.count}`
      );
      lines.push(`${this.name}_sum${renderLabels(constant, labels)} ${formatValue(value.sum)}`);
      lines.push(`${this.name}_count${renderLabels(constant, labels)} ${value.count}`);
    }
    return lines;
  }
}

export class Registry {
  private readonly metrics: Metric[] = [];
  constructor(private readonly constantLabels: Labels = {}) {}

  register<M extends Metric>(metric: M): M {
    if (this.metrics.some(m => m.name === metric.name)) {
      throw new Error(`metric "${metric.name}" is registered twice`);
    }
    this.metrics.push(metric);
    return metric;
  }

  /** The whole registry in the Prometheus text exposition format. */
  render(): string {
    const lines: string[] = [];
    for (const m of this.metrics) lines.push(...m.render(this.constantLabels));
    return `${lines.join('\n')}\n`;
  }
}
