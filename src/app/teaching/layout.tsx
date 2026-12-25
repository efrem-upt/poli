import { AppShell } from "@/components/AppShell";
import { requireProfessor } from "@/lib/auth";

export default async function TeachingLayout({ children }: LayoutProps<"/teaching">) {
  const user = await requireProfessor();
  return (
    <AppShell user={user}>
      {children}
    </AppShell>
  );
}
