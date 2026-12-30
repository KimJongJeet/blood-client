// The slots of the chain as our node reaches them, one short message for each: about half a kilobyte a second.

const HANDS = [1_000, 2_000, 5_000, 15_000];

/** Calls `tell` with every new slot while the page is looked at, until what it gives back is called. */
export function watchSlots(address: string, tell: (slot: number) => void): () => void {
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let [failed, last, over] = [0, 0, false];

  const open = () => {
    if (over || socket || document.hidden) return;
    const mine = new WebSocket(address);
    socket = mine;
    mine.onopen = () => mine.send('{"jsonrpc":"2.0","id":1,"method":"slotSubscribe","params":[]}');
    mine.onmessage = ({ data }) => {
      const slot = slotIn(data);
      if (slot === null || slot <= last) return;
      [last, failed] = [slot, 0];
      tell(slot);
    };
    mine.onclose = () => {
      if (socket !== mine) return;
      socket = null;
      timer = setTimeout(open, HANDS[Math.min(failed++, HANDS.length - 1)]);
    };
  };
  const close = () => {
    clearTimeout(timer);
    const mine = socket;
    socket = null;
    mine?.close();
  };
  const turn = () => (document.hidden ? close() : open());
  document.addEventListener("visibilitychange", turn);
  open();
  return () => {
    over = true;
    document.removeEventListener("visibilitychange", turn);
    close();
  };
}

/** The slot in a message of the socket, or null for any other message. */
export function slotIn(data: unknown): number | null {
  try {
    const slot = JSON.parse(String(data))?.params?.result?.slot;
    return Number.isSafeInteger(slot) && slot > 0 ? slot : null;
  } catch {
    return null;
  }
}
