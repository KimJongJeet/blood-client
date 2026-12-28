import logo from "@/assets/logobloodclient.png";

/** The logo: its own picture without its black ground. `art/pictures.mjs` cuts it and the icons of the tab out of
 *  `art/logobloodclient.png`. It is taller than wide, so `className` says how high. */
export function Mark({ className = "" }: { className?: string }) {
  return <img src={logo.src} width={logo.width} height={logo.height} alt="Blood Client" className={`block w-auto shrink-0 ${className}`} />;
}
