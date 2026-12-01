export function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

export const tick = () => new Promise((r) => setTimeout(r, 0));

/** In-memory MicroVM backend that records calls and can be told to block or fail. */
export function createFakeAws() {
  let seq = 0;
  const aws = {
    calls: [],
    /** Full parameters of every RunMicrovm call. */
    runParams: [],
    terminated: [],
    runGate: null,
    runError: null,
    tokenError: null,
    deleteImageError: null,
    deleteImageGate: null,
    terminateGate: null,
    terminateError: null,
    stateGate: null,
    vmState: "RUNNING",
    /** State RunMicrovm reports for a new MicroVM (AWS answers PENDING; most tests skip the wait). */
    runState: "RUNNING",
    terminatedStateFor: null,
    endpointFor: (id) => `https://${id}.microvm.example`,
    count(kind) {
      return aws.calls.filter(([k]) => k === kind).length;
    },
    async runMicroVm(params) {
      aws.calls.push(["run", params.imageIdentifier, params.clientToken]);
      aws.runParams.push(params);
      const id = `mvm-${++seq}`;
      if (aws.runGate) await aws.runGate;
      if (aws.runError) throw aws.runError;
      return { microvmId: id, endpointUrl: aws.endpointFor(id), state: aws.runState };
    },
    async createMicroVmAuthToken({ microvmId }) {
      aws.calls.push(["token", microvmId]);
      await Promise.resolve();
      if (aws.tokenError) throw aws.tokenError;
      return { token: `jwe-${microvmId}-${aws.count("token")}`, expirationInMinutes: 15 };
    },
    async getMicroVmState(id) {
      aws.calls.push(["getState", id]);
      if (aws.stateGate) await aws.stateGate;
      if (aws.terminated.includes(id)) return aws.terminatedStateFor?.(id) ?? "TERMINATED";
      return aws.vmState;
    },
    async terminateMicroVm(id) {
      aws.calls.push(["terminate", id]);
      if (aws.terminateGate) await aws.terminateGate;
      if (aws.terminateError) throw aws.terminateError;
      aws.terminated.push(id);
    },
    async deleteMicroVmImage(id) {
      aws.calls.push(["deleteImage", id]);
      if (aws.deleteImageGate) await aws.deleteImageGate;
      if (aws.deleteImageError) throw aws.deleteImageError;
    },
  };
  return aws;
}

/**
 * Hold back the answer of one upcoming call of a store method. The call itself still reads or takes
 * effect at the moment it is made, the way a database server answers a query whose reply then
 * arrives late; only its promise waits until `release()`. `skip` lets that many calls through first.
 */
export function holdNext(store, method, { skip = 0 } = {}) {
  const original = store[method];
  const reached = deferred();
  const gate = deferred();
  store[method] = function (...args) {
    if (skip-- > 0) return original.apply(this, args);
    store[method] = original;
    const result = original.apply(this, args);
    reached.resolve();
    return result.then(async (value) => {
      await gate.promise;
      return value;
    });
  };
  return { reached: reached.promise, release: gate.resolve };
}

export const ENV_OPTIONS = {
  targetPort: 8080,
  coldStartLoadingPage: true,
  zombieTtlMs: 14 * 24 * 60 * 60 * 1000,
  // Most tests look at a MicroVM whose app already answers; the ones about a starting app set this.
  appStartGraceMs: 0,
};
