// How long somebody waits for an answer.

/**
 * Asks a question that may be asked again: once more when it fails, or when there is no answer after `lateMs`. The first
 * answer counts, wherever it comes from. A connection that has died in the meantime swallows a question without a word, and
 * the second one goes over another. `ask` gets the time that is left. It is undefined if nobody has answered in time.
 */
export function twice<T>(ask: (timeoutMs: number) => Promise<T | undefined>, timeoutMs: number, lateMs: number): Promise<T | undefined> {
  const end = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    let [open, left] = [0, 2];
    const finish = (answer: T | undefined) => {
      left = 0;
      clearTimeout(late);
      clearTimeout(over);
      resolve(answer);
    };
    const send = () => {
      const time = end - Date.now();
      if (!left || time <= 0) return open ? undefined : finish(undefined);
      left--;
      open++;
      ask(time).catch(() => undefined).then((answer) => {
        open--;
        return answer === undefined ? send() : finish(answer);
      });
    };
    const late = setTimeout(send, lateMs);
    const over = setTimeout(finish, timeoutMs, undefined);
    send();
  });
}

/** What comes of this, or `instead` if it fails or takes longer than `ms`. */
export function inTime<T, U>(work: Promise<T>, ms: number, instead: U): Promise<T | U> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<U>((resolve) => (timer = setTimeout(resolve, ms, instead)));
  return Promise.race([work.catch(() => instead), late]).finally(() => clearTimeout(timer));
}
