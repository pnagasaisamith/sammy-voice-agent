---
name: order-tracking
sites: [swiggy.com, zomato.com, amazon.in, flipkart.com, myntra.com, meesho.com]
apps: []
triggers: [track my order, where is my order, order status, food delivery status, delivery eta, when will it arrive, swiggy order, zomato order, amazon order, flipkart order, my orders, parcel status, out for delivery]
---
How it works: each shop has a "My orders" / "Your orders" page listing recent orders with a status (placed, shipped, out for delivery, delivered) and an ETA; opening an order shows tracking steps.
Steps that work: open the shop named (amazon.in/gp/css/order-history, flipkart.com/account/orders, swiggy.com/my-account/orders, zomato.com/orders), browser_read_page, and report the newest order: item, status, ETA. If several shops could apply and none is named, ask which. Done when the newest order's status and ETA are read from the page.
Traps: read-only. NEVER press Cancel, Return, Reorder, Buy again, Pay, or change an address or tip. Never type a password or OTP: if a login shows, say the user must log in. Do not read out phone numbers or addresses beyond the area. Not for: placing, buying again, cancelling, returning, paying, tipping, or shopping for something new.
