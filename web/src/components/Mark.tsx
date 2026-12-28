import logo from "@/assets/logobloodclient.png";

/** The logo: a drop of blood with a B in it. It is taller than wide, so `className` says how high. */
export function Mark({ className = "" }: { className?: string }) {
  return <img src={logo.src} width={logo.width} height={logo.height} alt="Blood Client" className={`block w-auto shrink-0 ${className}`} />;
}
