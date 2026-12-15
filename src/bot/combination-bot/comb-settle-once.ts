export const createSettleOnce = <T,>(): {
  promise: Promise<T>;
  tryResolve: (value: T) => void;
  tryReject: (err: Error) => void;
} => {
  let settled = false;
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {
    promise,
    tryResolve: (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    },
    tryReject: (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    },
  };
};
