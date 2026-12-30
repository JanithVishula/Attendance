# Mora TT attendance: plan

Updated 30 December 2026. This replaces the earlier mobile app plan.

## Decisions

| Question | Decision | Reason |
|---|---|---|
| Phone app or website | Website only | Works on every phone, nothing to install or publish |
| Database | Neon (hosted Postgres), Singapore region | One shared online database, and the site can run on hosts without a permanent disk |
| Player sign-in | Index number only | Quick at practice. The captain checks who is really there |
| Captain and admin sign-in | Index number and password | Index numbers are not secret, and these accounts can change attendance |
| New accounts | Added by an admin or captain, or sign-up with approval | |
| Late cut-off and distance | 2.5 hours after the start, and 100 m, to begin with | Adjustable for each practice and venue |

## How it fits together

```
Phone or laptop browser  --HTTPS-->  Node server  -->  Neon Postgres
```

The server decides every check-in using its own clock and the distance from the venue. Browsers never connect to the database.

## Status

| Step | State |
|---|---|
| Check-in, registers, approvals, schedule, reports | Built and tested |
| Website redesign and faster pages | Built and tested |
| Postgres support | Built and tested |
| Connect the real Neon database | Done, with the hall and weekly times |
| Practice changes for one date, profile photos | Built and tested |
| Hosting with HTTPS | Ready for Vercel, not deployed yet |
| GPS test inside the hall | To do first, once hosted |
| Two-week trial with one squad | To do |
| Launch with both squads | To do |

## Costs, checked 30 December 2026

- Neon Free: 1 GB per project, 100 compute hours a month, sleeps after 5 minutes without use, restore window of 6 hours.
- Neon Launch: pay for what you use, with up to 7 days of restore.
- Vercel Hobby: free, for personal and non-commercial use only.

## Later, if wanted

- Link each player to their own phone, to make signing in for a friend harder
- Reminders before practice and for captains to confirm
