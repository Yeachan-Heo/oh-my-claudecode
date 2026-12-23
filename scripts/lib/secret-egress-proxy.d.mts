export interface ProxyDiagnosis {
  openssl: string;
  caCertificate: string;
  systemBundle: string;
  parentProxy: string;
}

export interface EgressSession {
  port: number;
  env: Record<string, string>;
  close: () => Promise<void>;
}

export function placeholderOf(name: string): string;
export function caDirOf(dir?: string): string;
export function diagnoseProxy(dir?: string): ProxyDiagnosis;
export function ensureCa(dir?: string): { ca: string; key: string; pem: string; bundle: string; system: string; extra: string; ref: string };
export function startEgressProxy(options: {
  dir?: string;
  names: readonly string[];
  resolve?: (host: string, port: number) => { host: string; port: number };
  upstreamCa?: string;
}): Promise<EgressSession>;
