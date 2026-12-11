---
name: college-portal
sites: [classroom.google.com, moodle.org, teams.microsoft.com, meet.google.com, zoom.us]
apps: [teams, zoom]
triggers: [classroom, classroom assignments, assignment due, pending assignments, college portal, lms, moodle, attendance, timetable, class link, online class, join class, meet link, submit date]
---
How it works: Classroom and LMS sites list classes as cards; each class has a Stream and a Classwork tab with assignments, due dates and materials. A "To-do" or "Assigned" view lists what is pending across classes.
Steps that work: pending work = browser_open classroom.google.com/a/not-turned-in/all (the To-do view), then browser_read_page and list each item: class, title, due date, soonest first. A single class = open its card, then Classwork. Offer create_reminder for the nearest deadline. Done when the list of pending items (class, title, due date) is read out from the page, nothing clicked beyond navigation.
Traps: read-only. NEVER click Turn in, Unsubmit, Join now, or upload anything without the user's explicit yes. Never type the college password or OTP. A portal needing VPN or login: stop and say so. Do not open attendance edit screens. Not for: submitting, turning in or uploading work, joining a live class, or editing attendance.
