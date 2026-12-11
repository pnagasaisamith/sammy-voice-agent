---
name: vercel-deploy
sites: [vercel.com, github.com]
apps: [vercel, git]
triggers: [vercel, deploy, push, publish, host, go live, github, repository, repo, domain, project name, oauth, sign in with github, ship it]
---
How it works: Vercel hosts a site from a GitHub repository or from a direct upload. Signing in uses GitHub OAuth in the browser; the project name becomes the web address.
Steps that work: check the folder first (what is in it, any secrets or .env files that must NOT be uploaded), tell the user what will go live and under what name, wait for their yes, then deploy. Report the live address only after opening it and seeing the page load.
Traps: THE OAUTH SCREEN NEEDS THE USER: stop, say "Vercel wants you to sign in with GitHub, do it in the browser then say continue". Never type credentials or approve OAuth on their behalf. Retrying the same sign-in loop does nothing. Never push secrets. Deploying is outward-facing: always ask first.
