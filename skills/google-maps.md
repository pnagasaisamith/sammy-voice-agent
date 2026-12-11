---
name: google-maps
sites: [maps.google.com, google.com/maps]
apps: []
triggers: [google maps, directions to, how to reach, route to, how far is, distance between, navigate to, nearest, near me, travel time, bus route, metro route]
---
How it works: Google Maps takes a place name or a from/to pair in the address. A directions page lists modes (drive, transit, walk, two-wheeler) with time and distance.
Steps that work: directions = browser_open https://www.google.com/maps/dir/<from>/<to> (URL-encoded; omit from to use the user's location). Place or "nearest X" = https://www.google.com/maps/search/<words>. Then browser_read_page or browser_see and report the best two routes: mode, minutes, kilometres, one line of the path. Say which mode you read. Done when the route or place page is loaded and you have read the mode, minutes and kilometres off the screen.
Traps: never share live location or start navigation sharing. If a place name is ambiguous, name the one you picked. Times change with traffic: say it is an estimate. Do not invent a distance if the page did not load. Not for: sharing a live location, booking a ride, or ordering anything.
