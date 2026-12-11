---
name: irctc-pnr
sites: [irctc.co.in, indianrail.gov.in, confirmtkt.com, railyatri.in]
apps: []
triggers: [pnr, pnr status, check pnr, train status, is my ticket confirmed, waiting list, wl status, coach position, where is my train, train delay, rac ticket]
---
How it works: a PNR is a 10-digit number. Status pages take the PNR and show passengers with booking status and current status (CNF, RAC, WL n), coach and berth, and the train. Live running status takes a train number.
Steps that work: PNR = browser_open https://www.confirmtkt.com/pnr-status/<pnr> (or the railway enquiry page), browser_read_page, report per passenger: current status, coach/berth, train, date. Running status = search the train number plus "running status" and read the top live result. Use only the number the user gave. Done when the status page shows each passenger's current status and you have read it back with the train and date.
Traps: read-only. NEVER book, cancel, or tatkal anything, and never log into IRCTC or enter an OTP or password. If no PNR was given, ask for it; never guess digits. Say statuses can lag a few minutes. Not for: booking, cancelling, tatkal, refunds, seat selection, or any request that needs the user's IRCTC login.
