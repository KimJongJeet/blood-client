/** A few empty places while the map is on its way. */
export const Waiting = () => (
  <svg viewBox="0 0 120 60" className="m-auto h-full max-h-[120px] w-full max-w-[240px] animate-pulse self-center p-3" role="img" aria-label="Loading the map">
    {[[60, 30, 15], [33, 24, 9], [88, 36, 11], [41, 44, 6], [78, 14, 6], [16, 38, 5], [106, 20, 4]].map(([x, y, r]) => (
      <circle key={x} cx={x} cy={y} r={r} fill="#ffffff" fillOpacity="0.04" stroke="#ffffff" strokeOpacity="0.16" strokeWidth="0.75" />
    ))}
  </svg>
);
