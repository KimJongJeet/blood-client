import { Sidebar } from "@/components/docs/Sidebar";

export default function DocsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="wrap grid grid-cols-[minmax(0,1fr)] gap-x-11 gap-y-4 max-lg:pt-4 lg:grid-cols-[216px_minmax(0,1fr)]">
      <Sidebar />
      <div className="min-w-0 lg:pt-10">{children}</div>
    </div>
  );
}
