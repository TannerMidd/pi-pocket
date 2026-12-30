// What each built-in feature does, in words for someone who has not used it: the first-run walkthrough shows them.
// Each key is a module's file in `src/server/extensions/`. `needs` names only modules a feature cannot work without;
// what merely works better together belongs in `note`. `test/feature-details.test.ts` checks that none is missing.
export const featureDetails = new Map([
    // Agents & automation
    [
        "agent-teams.ts",
        {
            does: "Pi can start other sessions, give each one a task, and collect the answers. You can open each session, watch it, and write to it.",
            helps: "Useful for big jobs with separate parts, such as one session on the server code and another on the tests.",
            note: "Pi hands larger jobs to other sessions by itself, and each session uses its own tokens. Sessions can work in the same folder.",
        },
    ],
    [
        "subagents.ts",
        {
            does: "Pi can hand a small task to a helper that works in the background and reports back. You can open a helper to watch it or talk to it.",
            helps: "Useful for a side task, such as a second opinion on a change while you keep talking to Pi.",
            note: "Each helper uses its own tokens. Helpers work in the same folder as the session.",
        },
    ],
    [
        "antigravity.ts",
        {
            does: "Pi can hand a whole task to Antigravity, Google's coding agent. It runs in the background, and Pi reads the result.",
            helps: "Useful if you already use Antigravity and want Pi to give it a task, such as a large code cleanup.",
            note: "Only the owner can use it, and it needs Google's agy program, installed and signed in on this machine. Google may record what Antigravity is sent, depending on your settings there.",
            needs: ["background.ts"],
        },
    ],
    [
        "schedules.ts",
        {
            does: "Sends Pi a message at a later time, or again and again. It works while nobody has the app open.",
            helps: "Useful for regular jobs, such as a summary of failed builds every weekday at 8:00.",
            note: "Each message starts Pi and uses tokens. Guests who can write to Pi can schedule messages too.",
        },
    ],
    [
        "run-outcomes.ts",
        {
            does: "Adds a label to reports and notifications when Pi finishes: Completed, Needs input, Blocked, or Outcome unclear.",
            helps: "Useful when several sessions run at once and you want to see from the notification which one needs you.",
            note: "Does nothing until you choose a classifier, a model that sorts text. Parts of Pi's final answers go to that model's provider, or stay here with the local model, Pulse Nano.",
        },
    ],
    [
        "background.ts",
        {
            does: "Pi can start a long command, keep working, and get a message when the command ends. You can read the output and stop the command.",
            helps: "Useful for a development server that must stay on, or a test run that takes 20 minutes.",
            note: "Commands can keep running after Pi's answer ends. On Windows it needs Git Bash.",
        },
    ],
    [
        "triggers.ts",
        {
            does: "Starts Pi when something happens elsewhere. It can watch a GitHub pull request or repository, or take messages from other services through a web address (a webhook).",
            helps: "Useful when you want Pi to act on a failed check in your pull request without being asked.",
            note: "GitHub watches need the gh program, signed in on the server. Repository watches also need PiP, and webhooks need a server address that the other service can reach.",
        },
    ],
    [
        "goals.ts",
        {
            does: "You give a session a check command, and Pi keeps working until it passes. It stops after five checks.",
            helps: "Useful when “done” is something a command can test, such as “/until npm test”.",
            note: "Each extra try uses more tokens. The check runs on this machine after each of Pi's answers.",
        },
    ],

    // Communication
    [
        "pocket-relay.ts",
        {
            does: "Connects a session to Discord, Slack, Telegram, Matrix, a news feed (RSS), or another web service. Messages from there reach Pi, and Pi can reply in the chat services.",
            helps: "Useful when you want to ask Pi something from a Telegram chat, or have it read a project's Discord channel.",
            note: "People in a connected chat can send text to Pi without an account here, and Pi's replies leave this machine. Only the owner adds connections, and most need a token from the service.",
        },
    ],
    [
        "relay-triage.ts",
        {
            does: "Checks Relay messages from people you did not mark as owners, and drops spam and attempts to trick Pi. It also holds back replies that seem to contain a secret.",
            helps: "Useful when Pi reads a public channel, such as an open Discord server.",
            note: "Does nothing until you choose a classifier, a model that sorts text. Messages and replies go to that model's provider, or stay here with the local model, Pulse Nano, and it can miss things.",
            needs: ["pocket-relay.ts"],
        },
    ],
    [
        "ask.ts",
        {
            does: "Pi can ask you up to 4 questions on a card. You tap an answer or type your own, and Pi waits for it.",
            helps: "Useful when a choice is yours to make, such as which of two designs Pi should build.",
        },
    ],
    [
        "ask-someone.ts",
        {
            does: "Pi writes a question for a person who does not use this app. You send them a link or the text, and their answer comes back for you to give to Pi.",
            helps: "Useful when only a client or a manager knows the answer, such as which price to show.",
            note: "Anyone with the link can open the question and answer once, with no sign-in. They must be able to reach your server's address.",
        },
    ],
    [
        "customization.ts",
        {
            does: "You ask Pi to change Pi Pocket itself, and the change shows in the tab you asked from. Undo takes it back.",
            helps: "Useful when you want another layout or look, such as your sessions on the right.",
            note: "New code stays off until you tap Turn on. It then runs with your rights, and later edits of it go live.",
        },
    ],
    [
        "surfaces.ts",
        {
            does: "Pi can show a card with buttons, check boxes, or a form in the conversation. What you tap or type goes back to Pi.",
            helps: "Useful when tapping is easier than typing, such as choosing which large files to delete.",
            note: "By default only the owner can use the controls on a card. Pi can open a card to guests or viewers.",
        },
    ],
    [
        "pip.ts",
        {
            does: "Adds PiP, an assistant you can open over any screen. It can check on your sessions, start and message them, and tell you when they finish.",
            helps: "Useful when you have many sessions and want to ask one place, such as “What needs me?”",
            note: "Only the owner has PiP, and it uses its own tokens. It can start sessions and send them work, but it cannot approve a risky action.",
        },
    ],
    [
        "agent-board-starter.ts",
        {
            does: "You and Pi can post messages, reply and track feedback across sessions. Open Agent Board in Tools.",
            helps: "Useful when several sessions need to compare notes without interrupting one another.",
            note: "The board is private to the owner and unavailable to Pi in shared sessions. If you share a session later, earlier tool results stay in its history.",
        },
    ],

    // Workspace
    [
        "guard.ts",
        {
            does: "Checks Pi's commands and file changes before they run. Risky ones wait until someone allows or denies them.",
            helps: "Useful if you want a chance to stop a command such as one that deletes a folder.",
            note: "Needs a one-time setup with a download of about 113 MB, and does not protect you until that is done. Guests who can write to Pi can also allow risky actions.",
        },
    ],
    [
        "gondolin.ts",
        {
            does: "Runs a session inside a small virtual Linux machine, with a copy of your project. Your real files change only after you review and apply the result.",
            helps: "Useful for code you do not trust, such as trying out a project you found online.",
            note: "Only the owner can use it, on Linux with hardware virtualization (KVM) or on a Mac with Apple silicon. Setup downloads software and a system image, and needs at least 2 GB of free disk space.",
        },
    ],
    [
        "plan.ts",
        {
            does: "Adds a Plan button. While it is on, Pi reads and explores but does not change your files, then proposes a plan for you to approve.",
            helps: "Useful before a large change, such as moving an app to a new database.",
            note: "It keeps Pi to planning, but it is not a security barrier.",
        },
    ],
    [
        "memory.ts",
        {
            does: "Keeps short lessons that Pi reads in later sessions, for one project or for all of them. Pi can suggest a lesson, and the owner approves it.",
            helps: "Useful for things you do not want to repeat, such as “Run the tests with make check”.",
            note: "Saved lessons are sent to the model with your sessions, including sessions that guests use. They add a few tokens.",
        },
    ],
    [
        "transcript-recall.ts",
        {
            does: "In a long session, older messages are shortened to a summary. This lets Pi look up the original words when it needs them.",
            helps: "Useful in sessions that last for days, such as when Pi needs the exact error from the start.",
            note: "What Pi looks up is sent to the session's current model and uses tokens. That can include messages first written with another provider's model, unless you turn that off.",
        },
    ],
    [
        "pocket-navigation.ts",
        {
            does: "Shows the navigation rail, the bottom bar on a phone, and the menus they open.",
            helps: "Useful for switching sessions, checking what needs you, and pinning shortcuts.",
            note: "Without it, basic controls still lead to sessions, Appearance and Extensions.",
        },
    ],
    [
        "pocket-files.ts",
        {
            does: "Shows the session's folder as a tree beside a file viewer, and Changes, a review of its uncommitted changes.",
            helps: "Useful for looking at what Pi wrote without leaving the conversation.",
            note: "Without it, tapping a file's path opens nothing. Viewers can follow a session, but not read its files here.",
        },
    ],
    [
        "browser.ts",
        {
            does: "Pi can open web pages in a real browser on this machine, click, type, and take screenshots. You can watch and use the same page.",
            helps: "Useful for web work, such as asking Pi to open your site and test the sign-up form.",
            note: "Needs Chromium, Chrome, Brave, or Edge on this machine. Pi, and guests who can write to Pi, can open what this machine can reach, including your local network.",
        },
    ],
    [
        "session-tags.ts",
        {
            does: "Lets you put labels on sessions and filter the session list by them.",
            helps: "Useful when the list gets long, such as one label for each client.",
            note: "Tags are shared. Guests who can open all sessions see them, and those who can write to Pi can change them.",
        },
    ],
    [
        "session-cleanup.ts",
        {
            does: "Removes archived sessions and the files Pi Pocket kept for them, or only their git worktrees (separate copies of a project).",
            helps: "Useful when old sessions take up disk space, such as those you have not used for 90 days.",
            note: "Only the owner can use it. A removed session is gone for everyone, so the app shows what will go and asks you first.",
        },
    ],
    [
        "hush.ts",
        {
            does: "Turns your speech into text in the message box. The speech is recognized on this server, not by an outside service.",
            helps: "Useful on a phone, when you would rather say a long message than type it.",
            note: "Needs a one-time download: about 74 MB for English, or up to 671 MB for a larger model. It does not run on Intel Macs, and guests who can write to Pi in all sessions use it too.",
        },
    ],
    [
        "pippen-voice.ts",
        {
            does: "Reads PiP's answers aloud when you talk to PiP in Assistant mode. The voice is made on this server.",
            helps: "Useful when you cannot look at the screen, such as when you ask PiP for news while you cook.",
            note: "Needs a one-time download of about 38 MB, and Spoken replies turned on in App settings. It speaks English only and does not run on Intel Macs.",
            needs: ["pip.ts", "hush.ts"],
        },
    ],

    // Creation & display
    [
        "pocket-sessions.ts",
        {
            does: "Shows your sessions in groups, with search, tabs, and what needs you first.",
            helps: "Useful for finding a session, and answering a call without opening it.",
            note: "Without it, the app shows a plain list with search and New session.",
        },
    ],
    [
        "pocket-home.ts",
        {
            does: "Shows your latest sessions, what needs you, and the ways to begin when no session is open.",
            helps: "Useful for going back to work with one key.",
            note: "Without it, the app shows the session list and New session alone.",
        },
    ],
    [
        "pocket-running.ts",
        {
            does: "Shows what runs now on a board, your subagents, the work bar over the message box, and linked sessions.",
            helps: "Useful for following work in more than one session.",
            note: "Without it, plain lists still show the work, and you can open, answer and stop it.",
        },
    ],
    [
        "pocket-peeks.ts",
        {
            does: "Shows other sessions as live tiles beside the open one, or as a strip on a phone.",
            helps: "Useful for watching and answering other sessions without leaving this one.",
            note: "Without it, the tiles are a plain list that you can open and answer from.",
        },
    ],
    [
        "pocket-workspace.ts",
        {
            does: "Arranges the session list, conversation, and panels as windows on a large screen and pages on a phone.",
            helps: "Useful for keeping the conversation in view while you work in a panel.",
            note: "Without it, a simple layout still gives you the list, the conversation and the menus.",
        },
    ],
    [
        "pocket-topbar.ts",
        {
            does: "Shows the session's title, status, folder and buttons above the conversation. Buttons that do not fit move to the menu.",
            helps: "Useful for checking which session you are in or opening its tools.",
            note: "Without it, the title and menu still work.",
        },
    ],
    [
        "pocket-transcript.ts",
        {
            does: "Shows the conversation: people's messages, Pi's answers and steps, and earlier history.",
            helps: "Useful for reading a session, reacting to an answer, or replacing how messages look.",
            note: "Without it, you can still read the words, answer approvals, and open each message's own menu.",
        },
    ],
    [
        "artifacts.ts",
        {
            does: "Pi can make web pages, documents, and images that open inside the app. Each change is kept as a new version.",
            helps: "Useful for results you want to look at, such as a chart, a report, or a small game.",
            note: "An artifact stays private to its session until someone shares it. Anyone with a share link can open it.",
        },
    ],
    [
        "pocket-composer.ts",
        {
            does: "Fits the message box, suggestions and buttons to the space above your keyboard.",
            helps: "Useful on a phone, where buttons that do not fit move to More actions.",
            note: "Without it, a simpler box still lets you write, attach files, send and stop.",
        },
    ],
    [
        "pocket-artifact-views.ts",
        {
            does: "Shows the artifacts from one session or all of them, and the controls for each version.",
            helps: "Use it to find an earlier version of a page or open it in its own tab.",
            note: "Without it, a plain list still opens your artifacts. A page that runs stays open.",
        },
    ],
    [
        "pocket-widget-views.ts",
        {
            does: "Shows saved widgets, their previews, and the controls to place them on the screen.",
            helps: "Use it to find a widget, mark a favorite or move an open widget.",
            note: "Without it, a plain library still opens widgets. The ones on screen keep running.",
        },
    ],
    [
        "pocket-progress.ts",
        {
            does: "Shows plan mode and its plans, the Done when check, and the summaries that stand for earlier messages.",
            helps: "Useful for seeing what waits for you, or replacing how a plan or a summary looks.",
            note: "Without it, plainer bars and sheets show the same words, and you can still approve a plan.",
        },
    ],
    [
        "things.ts",
        {
            does: "Pi can make small tools that you reopen from any session. Each one keeps its data.",
            helps: "Useful for something you come back to, such as a shared shopping list or a habit tracker.",
            note: "A new widget is open only to the person who made it and the owner, until someone shares it. A widget's code can contact other websites.",
        },
    ],
    [
        "design.ts",
        {
            does: "Opens a canvas beside the chat for screens and slides that Pi makes. You can comment on a part, edit text, compare versions, and export.",
            helps: "Useful for visual work, such as trying three versions of a home page.",
            note: "Pi's design checks and image or PDF exports need Chromium, Chrome, Brave, or Edge on this machine.",
            needs: ["artifacts.ts"],
        },
    ],
    [
        "pocket-automations.ts",
        {
            does: "Shows background logs, scheduled messages, webhooks and watches.",
            helps: "Useful for following a command or changing when a message goes out.",
            note: "This changes the display only. Background commands, Scheduled messages and Triggers have their own switches.",
        },
    ],
    [
        "diagrams.ts",
        {
            does: "Draws diagrams and math formulas in the conversation. Without it, you see the text they are written in.",
            helps: "Useful when Pi explains something, such as a flow chart of how a sign-in works.",
            note: "Drawing happens in the browser. Guests invited to a single session see the text instead.",
        },
    ],
    [
        "pocket-diff-fences.ts",
        {
            does: "Draws diff and patch code blocks in replies with the diff viewer and a Code tab. Without it, they show as plain code blocks.",
            helps: "Useful when Pi proposes or explains changes in a diff without editing a file yet.",
            note: "Drawing happens in the browser. Independent drop-ins for diff or patch fences take precedence over it.",
        },
    ],

    [
        "pocket-session-menu.ts",
        {
            does: "Decides what the menu of a session offers you: which actions, in what order, and what follows one. Without it, you get the app's own menu, which is the same until you change this.",
            helps: "Useful when you want something else to happen next, such as Archive that goes on to the next session waiting for you.",
            note: "It is yours alone: other people always get the app's own menu. The app still checks each press.",
        },
    ],

    // Tools & system
    [
        "codemode.ts",
        {
            does: "Pi can write a short script that uses many of its tools in one step. The script can use only the tools Pi already has.",
            helps: "Useful for repeated steps, such as reading 30 files and keeping only the lines that matter.",
            note: "It adds some instructions to what Pi reads. It can save tokens when a tool returns a lot of text.",
        },
    ],
    [
        "tool-search.ts",
        {
            does: "Keeps less-used tools out of Pi's instructions until Pi needs one. Pi then looks it up and loads it.",
            helps: "Useful when you turn on many features but most sessions are simple, such as short questions about code.",
            note: "Sessions start with fewer tokens. Pi takes an extra step the first time it needs one of these tools.",
        },
    ],
    [
        "freehand.ts",
        {
            does: "Gives Pi a very short prompt and one tool, the command line. Pi decides for itself how to work.",
            helps: "Useful if you want to compare Pi with almost no guidance, such as on a small coding task.",
            note: "Experimental, and it changes all normal sessions, including those of guests. Pi's other tools, project instructions, skills, and memory are not used while it is on.",
        },
    ],
    [
        "classifier-hub.ts",
        {
            does: "Shows the latest answers from your classifier, the model that some features use to sort text. You see counts, errors, and timeouts.",
            helps: "Useful for finding out why a feature such as Relay triage did not label a message.",
            note: "Only the owner sees it, and it does not keep the text that was checked. It stays empty until you choose a classifier and a feature uses it.",
        },
    ],
    [
        "gallery.ts",
        {
            does: "Lets you find and install extensions and themes that other people made. You can read an extension's code before you turn it on.",
            helps: "Useful when you want something that is not built in, such as another color theme.",
            note: "Only the owner can use it, and the list comes from GitHub. An extension that you turn on runs with your rights on this machine, so read it first.",
        },
    ],
    [
        "updates.ts",
        {
            does: "Checks for new versions of Pi Pocket and tells the owner. Many installs can update from the app with one tap.",
            helps: "Useful for getting fixes without checking yourself, such as when a new release repairs a bug.",
            note: "It asks npm or GitHub every 6 hours, and installs nothing by itself unless you turn that on. An update restarts the server for everyone.",
        },
    ],
    [
        "anthropic-subscription.ts",
        {
            does: "Makes requests to Claude look like they come from Claude Code, so that Anthropic counts them against your Claude subscription.",
            helps: "Only relevant if you sign in to Claude with a subscription, such as Pro or Max, and not with an API key.",
            note: "This is at your own risk, as Anthropic's terms and help pages disagree on this use. Anthropic could refuse the requests, bill them, or act on your account.",
        },
    ],
]);
