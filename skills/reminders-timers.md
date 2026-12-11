---
name: reminders-timers
sites: []
apps: []
triggers: [remind, reminder, remind me, alarm, wake me, timer, countdown, in 10 minutes, at 6pm, tomorrow morning, every day, every weekday, schedule, deadline, exam, submit, don't let me forget, yaad]
---
How it works: Sammy keeps a list of reminders and scheduled tasks on this computer; they survive restarts. A reminder is a label and a time. A scheduled task is something Sammy does by itself later or on repeat.
Steps that work: one-off "remind me to X at T" = create_reminder with label X and at = the exact date-time (work out "tomorrow", "in 20 minutes" from the current date and time; say the resolved time back). Repeating work like "every weekday at 8 check my portal" = schedule_task with kind and days. See what is set = schedule_list. Remove = schedule_cancel, only for the item the user named.
Traps: a time with no am or pm, or no day when it could be past, is ambiguous: ask once. Indian time zone (IST) unless told otherwise. Do not invent a time. Never cancel everything; cancel only the named item. A reminder is a notice to the user, not a message to anybody else.