export interface FaultCase<TImpl> {
  readonly id: string;
  readonly description: string;
  readonly brokenImpl: TImpl;
}

export interface FaultCalibrationResult {
  readonly totalFaults: number;
  readonly killedFaults: string[];
  readonly survivedFaults: string[];
  readonly passed: boolean;
}

/**
 * Zero-dependency fault calibration ("testing the test"):
 * Runs an invariant/test suite first against the real implementation (must pass),
 * then against each registered faulty implementation (must throw/fail).
 * Any fault that survives proves the test suite is tautological or vacuous!
 */
export function runFaultCalibration<TImpl>(options: {
  realImpl: TImpl;
  checkSuite: (impl: TImpl) => void;
  faults: readonly FaultCase<TImpl>[];
}): FaultCalibrationResult {
  const { realImpl, checkSuite, faults } = options;

  // Baseline sanity: the check suite must pass on the real implementation.
  checkSuite(realImpl);

  const killedFaults: string[] = [];
  const survivedFaults: string[] = [];

  for (const fault of faults) {
    let failedAsExpected = false;
    try {
      checkSuite(fault.brokenImpl);
    } catch {
      failedAsExpected = true;
    }
    if (failedAsExpected) {
      killedFaults.push(fault.id);
    } else {
      survivedFaults.push(fault.id);
    }
  }

  return {
    totalFaults: faults.length,
    killedFaults,
    survivedFaults,
    passed: survivedFaults.length === 0,
  };
}
