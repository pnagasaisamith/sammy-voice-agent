---
name: weather
sites: [accuweather.com, imd.gov.in, wttr.in]
apps: []
triggers: [weather, temperature outside, will it rain, chance of rain, feels like outside, forecast, how hot is it, umbrella, humidity, air quality, aqi]
---
How it works: live_data with kind weather returns now, tomorrow and air quality for a place. With no place it uses the user's approximate location.
Steps that work: live_data kind weather (add the city if the user named one). Answer in one or two lines: temperature, sky, rain chance, and a practical tip (umbrella, water). Include tomorrow only if asked or if it differs a lot. Air quality questions use the same result. Done when the answer names the place, the temperature in Celsius and the sky, taken from the live_data result.
Traps: do not open a weather website when live_data answered. Do not invent a number if the call failed: say the service did not answer. Give units in Celsius. Say which place you used. Not for: a question about a device's weather app or widget, or the weather in a story or essay.
