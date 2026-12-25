import { getT } from "@/i18n/server";
import type { User } from "@/lib/auth";
import { incomingContactCount } from "@/lib/contacts";
import { groupInviteCount } from "@/lib/group-events";
import { MainContent } from "./AppShell/MainContent";
import { Brand } from "./Brand";
import { LocationProvider } from "./LocationProvider";
import { NotificationBell } from "./NotificationBell";
import { PoliChat } from "./PoliChat";
import { StudentNav } from "./StudentNav";
import { UserMenu } from "./UserMenu";

export async function AppShell({ user, children }: { user: User; children: React.ReactNode }) {
  const t = await getT();
  // Professors have their own area: no student pages, reminders, settings or Poli.
  const professor = user.role === "professor";
  const invites = professor ? 0 : incomingContactCount(user.id) + groupInviteCount(user.id);
  return (
    <LocationProvider>
      <a href="#student-content" className="skip-link">{t.common.nav.skipContent}</a>
      <header className="app-header">
        <div className="shell-width flex min-h-16 items-center gap-2 lg:gap-5">
          <Brand />
          <StudentNav invites={invites} professor={professor} />
          <div className="ml-auto flex items-center gap-1 sm:gap-2">
            {!professor && <NotificationBell key={user.id} userId={user.id} invitationCount={invites} />}
            <UserMenu name={user.name} email={user.email} admin={user.role === "admin"} professor={professor} />
          </div>
        </div>
      </header>
      <MainContent id="student-content" tabIndex={-1} className="app-content shell-width">{children}</MainContent>
      {!professor && <PoliChat />}
    </LocationProvider>
  );
}
