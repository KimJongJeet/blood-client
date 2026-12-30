// A real proof for `blood_verifyGroth16`: whoever made it knows an x with x^3 + x + 5 = 35 and does not say which. With another
// number than 35 in `publicInputs` it does not hold.

export const GROTH16 = {
  proof: {
    a: "CsrpR2RURyZ/z1tO7Qvt4XFzlHDwnHmAjlC7QSzKGWQmSKMgn25I55tn6rrjTKpjpyijM1YOqJ/4qlOnjGXWcQ==",
    b: "EDfNj4XyI+xxVs04wBXG4yLp3tbgI/u4AduKOasdt2EFGl7sgfdbrL/KyQPc6KRGWNxvRy1WcuMPMei5PC5XUxxYBA5Puy7OrEvhOfKslwHM+A56f35Iy8io7Z+Tk9POJWChjkIHciPBtx3g9EGSI4VIMVuxzMfxw7KIaQgp+a4=",
    c: "HWS9AjqoiXoLiAK6aNCxx2Fw7QsC127WqDVl+tdxIZUmACNbfXmENGtDww1A80Iip2Eci7m93/FaCnmtWrwsUQ=="
  },
  vk: {
    alpha: "DOaADDgIj/ktMitz+51ayCZVXf2JIIya7MF3V3ucensEO1hpUHk91I/o1TjySh4tfJD5FwNDOKKX+5BHMKActw==",
    beta: "DfJGTwuZdlTve0SbcIpYoppt8SaNP2+o2AK1Zdv/UMESR9RaWnFnM3iRUOQ51Acu9zCl3ba1s44r7s3BImjmlyrkCUPe2zJdd+t8mSgbRGOHFWT/ApTwfk8LuVgX4Bq9KS6ECSQFQ0h1Y0vjsNv38Vz2VQ0GRaCoNBTrAjaQ154=",
    gamma: "AqiFR10qv59GSWirGY2YZY/iKdC/tNPHosOFcFLZowYUroxhzGqprCW4fs1o8zL1BC/4+WJ95h36ZE3JelnHvh9CQM0rRfVHtV1JIRhxrhvdV52mLv65wKsidC6rjLupAT/Ldq1A3atIdDirnOXOxqkVTQT81D9jEk7MM/N0Qiw=",
    delta: "AHwOx+4JPKhtMWp2xQfK0xNfINm8fNvjm3SAjZC6P/IgDBg5K2fKv/YE85Dr48szM45auiZViGOgzPvwGFzVaSeSPDMp6tj/klC+2llcoCXDd2KY/Iz7UliNF9/xszmPFMEVUGMpsAy27Rw0ru/DuYDKszQ1ggRcjJkiYcg9vO4=",
    ic: [
      "AwxL+DTrEQgQgF+NZfS0t8jTSuvmrViCvEqHlf9kbEsMCfuhryBDQfwivEhxb0j4D2h05x3o61B11kjAL/eNUw==",
      "B1M6lQJ/8R5cUfD4g7aq0pAcj0mVO4Ex3t32Ui/Fb/0iatkqMAA2iOy3s9TjrtqTZGSL74NXsFHgov0Dh1I4JA=="
    ]
  },
  publicInputs: [
    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACM="
  ]
};
