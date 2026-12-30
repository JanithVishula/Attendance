# Mora TT Attendance

Attendance for University of Moratuwa table tennis practices. Players check in on their phones, and captains confirm the register.

## How attendance works

1. Weekly practice times are set once under **Schedule**. One-time practices can be added too.
2. During practice, a player taps **Check in**. The server checks its own clock and the player's distance from the venue.
   - Up to the late cut-off (2.5 hours after the start by default): **Present**
   - After that, until practice ends: **Late**
   - Before or after practice, or too far away: refused
3. A player who cannot come taps **Can’t come?** and gives a reason. The captain sees it in the register and taps the player to excuse them. A reason alone does not excuse anyone.
   When practice ends, everyone who did not check in and was not excused becomes **Absent**.
4. The team's captain corrects any mistakes, giving a reason, and taps **Confirm register**. The register then locks.
   Captains have 24 hours to do this. After that, only an admin can edit or confirm it.

| | Player | Captain | Admin |
|---|---|---|---|
| Check in, see own record | Yes | Yes | No |
| Registers, players, reports | No | Own team | Both teams |
| Schedule and venues | No | Own team and shared practices, all venues | Everything |
| Choose captains, reopen confirmed registers | No | No | Yes |

## One phone, one player

- The first time a player signs in, they type their index number and set up their phone with its fingerprint, face or screen lock. This uses passkeys, so the fingerprint or face never leaves the phone.
- After that, only that player can sign in on the phone, and their index number opens only there. Any browser on the same phone usually works.
- Every check-in asks for the fingerprint, face or screen lock again.
- A player's first check-in with a phone is flagged in the register, so the captain can make sure it is really them.
- **New phone:** a captain or admin opens the player under Players and chooses **Allow new phone**. This signs the old phone out. Only an admin can do this for a captain.
- **Phone does not support it:** the player cannot sign in, so the captain marks them present in the register.
- Passkeys belong to the site's address. If the address changes, everyone needs **Allow new phone** and has to set up again.

## Accounts

- **Players** are added by an admin or captain, or create an account and wait for approval. They have no password.
- **Captains and admins** sign in with a password, on any device, because they can change attendance. Making someone a captain shows a temporary password once. Captains set up a phone on the Home page before they check in.

## Try the demo

Needs Node.js 22.13 or newer.

    npm install
    npm run demo

Open the address it prints. Sign in as `M2` (player), or with the password `practice` as `M1` (men's captain), `W1` (women's captain) or `admin`.
The demo needs no database account. Its data disappears when it stops. The hall is an approximate campus position. To check in from elsewhere, sign in as `admin`, go to Schedule, edit the venue and choose "Move to where I am now".

## Set up with Neon

1. Create a project at https://neon.com. Choose the **Singapore** region, the closest one to Sri Lanka. It cannot be changed later.
2. In the Neon dashboard choose **Connect** and copy the pooled connection string.
3. Copy `.env.example` to `.env` and paste it in as `DATABASE_URL`. This string gives full access to the data, so never share it or put it in git.
4. Run these. The tables are created automatically.

        npm install
        npm run create-admin -- <login id> "<name>"
        npm start

5. Sign in as the admin. The New Gymnasium and the weekly practices (Monday and Wednesday 4:30 to 10 pm, Friday 6 to 10 pm, Saturday 9 am to 12 pm) are already there. The hall's map position comes from OpenStreetMap, so confirm it: stand in the hall with a phone, go to Schedule, edit the venue and choose "Move to where I am now". Then add the players.
6. Open each captain under Players and choose **Make captain**.

If an admin forgets their password, run `create-admin` again with the same login id.

## Hosting on Vercel

1. Push this project to a private GitHub repository.
2. In Vercel choose **Add New, Project** and import it. Leave the build settings alone, because `vercel.json` sets them, including the Singapore region.
3. Before deploying, open **Environment Variables** and add `DATABASE_URL` with the value from your `.env`.
4. Deploy, then open the address on a phone and sign in as the admin. Every later push to the main branch updates the site.

Vercel serves `public/` itself and runs the API from `api/index.js`. The free Hobby plan is for personal, non-commercial use only.

## Hosting anywhere else

Any host that runs Node works with `npm start`.

- **HTTPS is required.** Phone browsers do not share location with plain `http://` sites, apart from `localhost`.
- Host the site in or near Singapore, next to the database. A distant host makes every page slower.
- It needs no permanent disk, because all data is in Neon. Several copies can run at once.
- Neon's free plan can only restore the last 6 hours. Export a backup every week, for example with `pg_dump` and the direct (not pooled) connection string.

| Setting | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | none | Neon connection string |
| `PORT` | 3000 | Port to listen on |
| `SITE_HOST` | Vercel's production address | The address passkeys belong to, such as `example.com`. Other hosts use the address in the browser |
| `TRUST_PROXY` | off | Set to `1` only behind an HTTPS proxy, so sign-in limits use each visitor's real address. Not needed on Vercel |

## Changing practices

- **Every week:** Schedule, then Edit next to the practice.
- **One date only:** Practices, open the date, then Change this practice. You can also leave players a message there.
- **Skip a date:** open it and choose Cancel this practice. It will not count in anyone's attendance.
- **Extra practice:** Schedule, Add a practice, One time only.

## Team page

Everyone signed in can see the captains, vice-captains and team manager, with their photo, faculty and batch, and phone number if one was added. An admin sets the position under Players: open the player and choose a team position. Vice-captain and team manager are titles only. Captains are chosen with **Make captain**, which does give access.

## Photos

Players can add a profile photo, their faculty and batch, and playing hand. Photos are shrunk on the phone and stored in the database. Only the player, their captain and admins can see them, except that everyone sees the photos on the Team page. Players can remove their own, and captains and admins can remove them.

## Limits to know about

- Whoever signs in first with an index number locks it to their phone, so get everyone to set up at the first practice.
- Someone who has a friend's phone and its screen lock PIN can still check in for them.
- A determined player can fake GPS. The register flags two players using the same phone and shows refused far-away attempts, but the captain's look around the hall is the real check.
- Location comes from the player's own phone, the same position Google Maps shows. The browser asks for permission first. It is read only at check-in, so the app cannot tell if someone leaves early. Captains can correct that.
- Coordinates are not stored, only the distance from the venue and the GPS accuracy.
- A location rougher than 100 m is refused. If a player might really be outside the allowed distance, the register says so, and the captain should check.
- A check-in counts from the tap, not from when the phone finds its location (up to 30 seconds).

## Tests

    npm test
