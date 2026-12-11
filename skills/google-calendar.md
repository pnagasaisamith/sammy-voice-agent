---
name: google-calendar
sites: [calendar.google.com]
apps: []
triggers: [calendar events, my calendar, my schedule, my day agenda, events this week, am i free, free slot, class timetable, upcoming events, schedule for tomorrow]
---
How it works: calendar.google.com shows day, week or month grids; the left rail lists calendars. Each event chip shows time and title; clicking opens details.
Steps that work: read the schedule = browser_open calendar.google.com/calendar/u/0/r/day (or /week, /month), then browser_read_page or browser_see, and list events by time. For a free slot, list gaps between events. To draft an event, open the create view and fill title, date, time, then STOP at the Save button. Done when the events for the asked day or week are read from the page, or a drafted event sits unsaved on screen for the user.
Traps: NEVER press Save, Send invitation, or add guests without the user's explicit yes. Never delete or move an event. If sign-in shows, tell the user to sign in; never type credentials. A reminder for the phone is better made with create_reminder. Not for: sending invitations, saving, deleting or moving events, or a phone reminder (use create_reminder).
