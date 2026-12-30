import { METEORA_DLMM_PROGRAM, ORCA_WHIRLPOOL_PROGRAM, RAYDIUM_CLMM_PROGRAM, TOKEN_PROGRAM } from "../src/lib/safety-read.ts";

export const TRUMP = "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN";
/** The first bytes of four pools of TRUMP, as our node gave them on December 31, 2026. In the last one the money stands first. */
export const POOLS: [address: string, program: string, size: number, head: string][] = [
  ["3C5YE97HADPDxZehYq9Cis8AXr9aNyrUsczKzE1nDbW9", METEORA_DLMM_PROGRAM, 904, "IQsxYrVlsQ0QJx4AWAKIE0CcAAAwVwUAVlX//6qqAADoAwAAAAAAACBOAAAAAAAA3f7//wAAAADoczVrAAAAAAAAAAAAAAAA/goAAN/+//8KAAABECcAAFZbeLrsW9b/BmMzGOog5/Y5jS8ygOj3+MOATiiOeKeNxvp6877brTo9ZfNqq8l0MbG75MLS9uDkfKYCA0UvXWG1Gp0hHVYdRherODgpBNN1UezvGkpeaGygbfpf/BhzF/aAv1YgWYSsdHYzByzXnLXu3W8tOsXTDPFHxVg2V9Lc4QDoAAAAAAAzGckBAAAAAAAAAAAAAAAAAAAAAAA="],
  ["5WrgXzWiz93g4L5XBmr3ggMybW5gfL7drNAKoQMgpDHc", ORCA_WHIRLPOOL_PROGRAM, 653, "P5XRDOGAYwkT5EH4ORPKaLBjT7Al/eqohzfoQRDRJV41ezN33e4czf8QAAYEQAYUBRi8OhhMAAAAAAAAAAAAAACAT+V0LwiI3QAAAAAAAAAAs/T//50oEwAAAAAAP9IIAAAAAABWW3i67FvW/wZjMxjqIOf2OY0vMoDo9/jDgE4ojninjUXLPKtZmNoa0hUALu5qDagOKqV9TabZJzScUNDwgPuoJfbRKBtpHxcAAAAAAAAAAMb6evO+2606PWXzaqvJdDGxu+TC0vbg5HymAgNFL11hINMhcp3aBYjx9EruMkk8f8bsOq1izAWRSJiCp3VJq7M="],
  ["CRoTdDUM3NJGbuvB7Vr9rhmRxnSswMjnTLC1ANjhwsdq", RAYDIUM_CLMM_PROGRAM, 1544, "9+3j9dfD3kb/vwMkKhXOGC0+xLadlmOwEYhmCdTRCky/7YydGycrB2nwsFQPpVGboxO9AutV20DPVDKfLKg2qvJOtdwjCT8DE1ZbeLrsW9b/BmMzGOog5/Y5jS8ygOj3+MOATiiOeKeNxvp6877brTo9ZfNqq8l0MbG75MLS9uDkfKYCA0UvXWESp5RyOf67i/6F/QQboDJJ3Yb/kALDeTDBt53OhsiR13boVOk9GYTS/2nhkGPi+W+rjXUDBSXB4jUCIRZaKxrdd42Pdk2uE/5Kk+VXz22o9Y81cYyUWTt1a8zLA5x37I8GBgoAvlVbuzwAAAAAAAAAAAAAAFV58fxVPZ3dAAAAAAAAAAA="],
  ["GQsPr4RJk9AZkkfWHud7v4MtotcxhaYzZHdsPCg9vNvW", RAYDIUM_CLMM_PROGRAM, 1544, "9+3j9dfD3kb/wnOkEPOaHXiIxRyjpUZScnkl1SZi/L29VIDs7GyT1T+StivdrD7ipOI8T0xV0B0nFjqkriSC5rmhamLpjcjGJAabiFf+q4GE+2h/Y0YYwDXaxDncGus7VZig8AAAAAABVlt4uuxb1v8GYzMY6iDn9jmNLzKA6Pf4w4BOKI54p41h6fkncfsZqjSsQBLg0OykmyNAzlI4HT1ueCoU+cIzRCDvSZYnuaSRDWuop4/oP19hR7mg6zFx1Zw8oCmmyz7JlSGd/ulnm4QseixgX7unQ4r94Al4CxVL/uLiBGPY2qkJBjwAd3L3QwAAAAAAAAAAAAAAAKllXABSFW9HAAAAAAAAAAA="],
];
export const bytesOf = (size: number, head: string) => {
  const bytes = new Uint8Array(size);
  bytes.set(Buffer.from(head, "base64"));
  return bytes;
};
/** A token account with so much in it. */
export const vault = (amount: bigint) => {
  const data = new Uint8Array(165);
  new DataView(data.buffer).setBigUint64(64, amount, true);
  return { owner: TOKEN_PROGRAM, data };
};
