const SPOTS = [[60, 30, 15], [33, 24, 9], [88, 36, 11], [41, 44, 6], [78, 14, 6], [16, 38, 5], [106, 20, 4], [62, 52, 4], [47, 9, 4], [106, 40, 4], [20, 18, 3], [74, 53, 3], [28, 47, 3], [93, 14, 3], [9, 28, 2.5], [115, 31, 2.5]];

/** A few empty places while the map is on its way. */
export const Waiting = ({ className = "max-h-[120px] max-w-[240px]" }: { className?: string }) => (
  <svg viewBox="0 0 120 60" className={`m-auto h-full w-full animate-pulse self-center p-3 ${className}`} role="img" aria-label="Loading the map">
    {SPOTS.map(([x, y, r]) => (
      <circle key={`${x} ${y}`} cx={x} cy={y} r={r} fill="#ffffff" fillOpacity="0.04" stroke="#ffffff" strokeOpacity="0.16" strokeWidth="0.75" />
    ))}
  </svg>
);
