# Putting Poli on student.upt.ro

The request: offer Poli on student.upt.ro, with administrator, professor and student
accounts, so that a lab professor can change students' timetables and add tests and exams.

The accounts and the professor tools are in the app. Putting it on student.upt.ro needs
UPT's cooperation, because that portal belongs to the university.

## What we know about the portal

student.upt.ro is UPT's administrative student portal (study contract, grades, fees,
dormitory payments, the virtual student card). Students sign in with their institutional
account, `prenume.nume@student.upt.ro`
([UPT's guide](https://www.upt.ro/articole/ghid-student-upt), in Romanian). We found no
public API or plugin mechanism for third-party applications, and do not know which
identity system signs people in. Only UPT's IT team can answer that.

## Ways to integrate

| Option | What UPT does | What changes in Poli |
|---|---|---|
| A link in the portal to Poli on a UPT address, such as `poli.upt.ro` | DNS record, a server (or keep the current host), add the link | Set `APP_URL`, and on a server other than Railway `TRUSTED_CLIENT_IP_HEADER` (see below). Add the new `/api/google/callback` address to the Google OAuth client |
| The same, plus signing in with the institutional account | Say which identity system they use and register Poli as a client | A sign-in route for that system, which creates or links the account by e-mail |
| Poli under a path, such as `student.upt.ro/poli` | Route that path to Poli's server | A Next.js `basePath`, and the app's own `/api/...` addresses have to follow it |

The first option needs no new code and is the place to start. The second is the one that
makes it feel like part of the portal: nobody creates a password, and professors are
recognised from the university's data. It is not built yet, because it depends on the
identity system.

On a UPT server, set `TRUSTED_CLIENT_IP_HEADER` to the header in which the proxy in front of
Poli puts the visitor's address, and make the proxy overwrite any value the visitor sends.
Without it every visitor counts as one client: 30 wrong sign-ins from anyone block everyone's
sign-in for 15 minutes, and everyone shares the limit of 30 registration links.

## Setting up professors today

1. A professor registers with their e-mail address. List the address in `PROFESSOR_EMAILS`
   beforehand, or have an administrator change the role in **Admin** afterwards.
2. In **Admin → Teaching**, the administrator assigns each class: professor, group, course
   and activity (lab, seminar and so on).
3. The professor's home is **Teaching**. A change there reaches the students' calendar,
   exports, subscription feed, Google Calendar and notifications.

## How professor changes behave

- A change is for a date: one session, or that session and all later ones. The faculty's
  published timetable is never rewritten, so a new import does not erase the change. If an
  import corrects the room or the hour, the change follows. If it changes both, moves the
  class to another day or removes it, the professor's page lists the change so it can be made
  again.
- It can be for the whole class or for chosen students. A change to a lecture or other
  meeting shared by several groups reaches all of them.
- "Whole class" for a test or extra class does not include students of other groups who only
  attend one of the class's alternative lab slots. The professor can choose them by name.
- Students cannot move what a professor set, or hide it on its own. Unticking the whole
  class in their timetable settings removes it together with the class.
- A professor sees the names and e-mail addresses of the students in their classes, and
  when a student is busy, never what they are doing.

## To settle with the university

- **Which identity system** signs students and staff in, and whether Poli may use it.
- **Class lists.** Poli only knows the students who registered and chose their group and
  courses. Official lists would be needed for a professor to see everyone.
- **Teaching assignments.** Entering them by hand works for a pilot. A faculty-wide
  rollout needs an export of who teaches which lab to which group.
- **Personal data.** Professors now see data about students, so the university's data
  protection officer should confirm the legal basis and the privacy notice before real
  students are involved.
- **Exams.** Whether an exam a professor adds is informal, or must match the faculty's
  published exam schedule. Poli shows both and does not check one against the other.
