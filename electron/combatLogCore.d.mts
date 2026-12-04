import type { BossPull } from '../src/types/logTypes';

export interface CombatLogParseResult {
  pulls: BossPull[];
  zoneName: string;
  logDate: Date | null;
}

export interface CombatLogParser {
  /** Date of the first encounter seen in the log (null until one has started). */
  readonly logDate: Date | null;
  processLine(line: string): void;
  finish(): CombatLogParseResult;
}

export function createCombatLogParser(options?: {
  shouldIncludePull?: (index: number, encounterId: number) => boolean;
  /** Called with each finished pull as soon as it ends (live logging). */
  onPull?: (pull: BossPull) => void;
}): CombatLogParser;
