export type OutageSource = 'tauron' | 'mpwik';
export type OutageKind = 'planned' | 'emergency';
export type MatchConfidence = 'exact' | 'probable' | 'street_partial' | 'street_wide' | 'none';

export interface StreetRecord {
  symUl: string;
  ekosystemId: string;
  cecha: string;
  name: string;
  fullNorm: string;
  coreNorm: string;
  displayLabel: string;
}

export interface HouseNumberPoint {
  num: number;
  suffix: string;
}

export type ParsedNumberSpec =
  | { kind: 'single'; point: HouseNumberPoint }
  | { kind: 'composite'; a: HouseNumberPoint; b: HouseNumberPoint }
  | {
      kind: 'range';
      start: HouseNumberPoint;
      end: HouseNumberPoint;
      parity: 'any' | 'even' | 'odd' | 'implicit_even' | 'implicit_odd';
    };

export interface ParsedStreetClause {
  rawClause: string;
  cecha: string;
  streetNorm: string;
  matchedSymUls: string[];
  specs: ParsedNumberSpec[];
  hadPlots: boolean;
  isPartialSegment: boolean;
  hadUnparseableTokens: boolean;
}

export interface NormalizedOutageRaw {
  source: OutageSource;
  externalId: string;
  kind: OutageKind;
  startUtc: string;
  endUtc: string;
  endEstimated?: boolean;
  rawMessage: string;
  extraNote?: string;
  sourceUrl: string;
}

export interface PreParsedOutage extends NormalizedOutageRaw {
  clauses: ParsedStreetClause[];
}

export interface OutageSnapshot {
  version: 1;
  parserVersion: number;
  source: OutageSource;
  contentHash: string;
  changedAt: number;
  lastOkAt: number;
  lastAttemptAt: number;
  consecutiveFailures: number;
  skipUntil: number;
  lastError?: string;
  events: PreParsedOutage[];
}

export interface OutageMatchResult {
  matched: boolean;
  confidence: MatchConfidence;
  matchedClause?: string;
}

export interface MatchedOutage {
  outage: PreParsedOutage;
  confidence: Exclude<MatchConfidence, 'none'>;
  matchedClause: string;
}
