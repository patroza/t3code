# Lead threads

A lead thread handles one piece of related work from a single conversation. You talk to the lead. It splits the work up, starts a thread for each part and tells you what matters.

## Start one

- Choose **New lead thread** in the sidebar header, or run it from the command palette. It starts in the project you have open.
- To turn a thread you already have into a lead, choose **Make this a lead thread**. **Stop leading: make this a normal thread** turns it back. Both are in the menu behind the open thread's title, in the command palette, and under **Organize** when you right-click a thread in the sidebar.
- On mobile, tap the open thread's title, or touch and hold a thread in the list and choose **More**. **New lead thread** is on the screen where you start a new thread. It uses the project and model chosen there.

Then describe the work as you would to a colleague, such as “Get checkout ready to launch. Use one thread for each: the messages, free shipping, the coupon fix.”

When you write to a lead, it answers at once if it knows the answer. Otherwise it first tells you in one line what it is going to do, then hands anything longer than a quick look to a thread and comes back with the result.

## Put existing threads under a lead

Choose **Put under a lead** and pick the lead. **Take out of its lead** puts it back. You find both in the same places.

- The thread moves as it is. Its history, running work, schedules, pull requests and its own threads come along, and other agents reach it as before.
- It leaves the sidebar and shows in the lead's list, where you can answer its questions. A thread that is a lead itself stays in the sidebar as well.
- You are not notified when a moved thread finishes, because it now belongs to the lead. It stays open until you or the lead settle it.
- The lead's stop button does not stop it.
- T3 Code removes the step details of a moved thread after 2 idle days instead of 30. Its messages stay.
- **Take out of its lead** brings the thread back to where it was: under the lead it had before, or to its own row with its group and pin. If that lead or group is gone, it gets a plain row of its own.

## What you see

- **Messages.** Only what the lead writes for you. Its own tool calls, reasoning and notes are hidden. Use the eye button in the thread list to show them. On mobile it is at the end of the list. If a turn ends without a message to you, the lead's last reply shows instead. In a thread you turned into a lead, the answers it gave you before stay visible. The last messages between you and the lead are there when you open it, however much its threads did since.
- **Queue.** Only your own queued messages. Reports from its threads and other automatic messages still wait their turn, but show only with the lead's own work. When they do not get through, a line above the composer says so:
  - **On hold**, for example after you stopped the lead: select **Resume thread** in the composer to go on.
  - **Waiting since a time:** the oldest one waits for more than 10 minutes, or the lead does nothing and has not started it for 3 minutes. **Show** brings up the lead's own work. When the lead is idle, **Send now** starts the next one.
- **Questions.** When the lead or one of its threads needs a decision from you, a card appears above the lead's composer. Pick an option, or choose **Answer manually**. On web and desktop, picking an option sends it. On mobile, and for several choices, use the button below, which stays in view however long the question is. Use the arrows when there are several. On mobile, the open list of threads takes the card's place. The answer goes straight to the thread that asked.
  - **Answer manually** makes the composer answer that card, with everything it can do: text, voice, images and files. An image alone is an answer too, and it goes together with an option you picked. The line above the composer names the question, and ✕ there goes back to a normal message. What you had written to the lead waits meanwhile, and a half-written answer stays with its question. The card then shows it, and an option you pick there takes it along.
  - If the question closes while you write, that line says so. Nothing is sent, and ✕ turns your text and images into a normal message you can send or delete. So does leaving the conversation, and so does a question that closes after you left your answer half-written. The same happens when you dismiss the card yourself.
  - From the [overview](#overview), **Answer manually** opens the conversation where the question can be answered. After you send or press ✕ you are back in the overview.
  - Without **Answer manually**, a message to the lead stays a normal message. It does not answer the card.
  - When one way is clearly better and easy to change later, the agent builds it first and asks at the end: the card links the result, and you keep it or switch to another way. It still asks first when something is hard to undo, when your words can mean different things, or when no way is clearly better.
  - You can select and copy a card's text. On a phone, hold it; a tap on an option picks it.
  - A command for you to run is in a code block with a copy button. A long one is in the message before the card, and the card's heading takes you to that point.
  - Select a card's heading, the one with the small arrow, to see where the question came up. The conversation shows the question at the point where it was asked, with what was said before it above. For a thread below the lead, it opens that thread there. For the lead's own card, it folds the card. Once you answer, your answer shows the question instead. A question that an agent asks with its own tool, without a card, leads to the agent's last message before it.
  - On mobile, a card also folds while you write a message to the lead. The line shows how the question starts. Tap it to open the card again, with what you had picked or typed. A new question opens by itself.
  - A card closes as soon as you answer it. The answer is sent in the background, also after a restart of the app or once a server you cannot reach is back. If the server does not take it, the card comes back with your answer and the reason, and stays until you answer again or dismiss it. If the question was already answered elsewhere, the card stays away. A notice shows what was not sent, unless the same answer already counted.
  - After you start the app or come back to it, the lists and cards of a server show its questions once it has said which ones are still open. The same goes after it was away for more than about 10 seconds. Back in the app, the thread you have open waits for the server as well, and until then shows only a question you have begun to answer. If you were writing an answer in a thread and the question was answered elsewhere meanwhile, your text moves to the message field and a notice says so.
  - An answer that cannot be sent for a few seconds shows as **Waiting to be sent** with the reason, in the thread and in the overview. It goes out by itself as soon as it can, and never holds up another answer. **Try again** sends it at once. **Take back** opens its card again, as long as the answer has not left.
  - Questions inside any thread work the same way. An approval also closes at once, but it is never sent later by itself: if it does not get through, it opens again and says why, and you decide again.
  - A card stays until you answer it, dismiss it with ✕, or the agent takes it down, whatever is written after it. It also survives a restart of the server.
  - Cards also come from threads further down, such as one that a lead's thread started on another machine. The lead's row in the thread list says **Input** exactly when the lead has a card or an approval for you.
  - Some waits have no question, such as a sign-in or a [workflow](./workflows.md) that waits for you. Their card says what they wait for, and its heading opens the thread. When a workflow on that machine waits for your answer, the card opens that run too.
  - Asking does not hold the lead up, and the composer stays free: you can write to the lead while its cards are open.
  - Stopping a turn takes down the cards asked in that turn. Settling, archiving or deleting a thread takes down its cards too. Only a lead keeps its own when you settle it.
- **Threads.** The list takes the place of the thread details card and has up to five groups.
  - **Needs you:** the thread asks something or wants an approval.
  - **Ready to merge:** the thread finished and only merging is left. Every open pull request of its own is out of draft, has no conflict, failed or running check, and misses no review, and GitHub says it can merge. This is a status, not a request: the lead or the thread may merge it by itself.
  - **Working:** the thread runs, or waits for something and carries on by itself. A waiting one says what for, such as “Waiting on #123”.
  - **Active:** the thread finished its turn and is not settled yet. It says what is missing, such as “PR #123 checks running”, “in review” or “has conflicts”. “Can't merge yet” means that a rule of the repository holds it, such as a required check that has not started. With several pull requests it reads “1 of 2 ready · PR #124 checks failing”. “Nothing open” means it can be settled: ask the lead, or settle it yourself. A thread that failed is here too, with a red mark.
  - **Settled:** done, and folded away.

  The pull request states are those T3 Code last read from GitHub, so they can be some minutes old. An optional check that fails or runs also keeps a thread out of **Ready to merge**. On other hosts than GitHub, and on machines with an older server, a thread is never called ready. It says “checks passed” or “approved” instead.

  Threads with nothing new are greyed out. A finished thread on a machine this app is not connected to shows as settled. Select one to open it, or use the stop button to stop the lead and everything still running. Threads that only wait keep waiting. The line above the list sums it up, such as “2 need you · 8 working · 3 active · 193 threads”. The first number is open questions and approvals, as in the sidebar, so one thread can count twice. Active threads are those under **Ready to merge** and **Active**. The last number is all threads, also settled ones. On mobile, this line is above the composer: tap it to open the list.

- **Sidebar.** The lead's row says how many questions and approvals wait for you, or how many are working or waiting. See below for the section it is in. A lead's row is laid out like your other rows, with two differences: the project's place shows the icon of the lead's own project and how many more its open threads are in, such as +2 (point at it for the names), and the machine's place says what its threads are doing.

## Who can answer a card

Only you can answer a card an agent put up with T3 Code's `ask_user`. T3 Code refuses an answer from any agent, also from one on a linked machine. Your answer is stored as your message, with the question in it, and agents cannot edit it.

Some agents also ask with their own question tool. Another agent, such as the lead, can answer those. Such an answer reads “Answered by an agent” in the thread that asked, and is sent under that agent's name.

This keeps agents from answering through T3 Code's tools. It is not a barrier against an agent with full access to your computer: it can sign in as you with the `t3` command, use a browser where you are signed in, or change the database.

In a thread, agents can see where your messages and answers came from. One sent through a session made with the `t3` command, or by a bot, is marked as coming from a bot.

The same goes for scheduled tasks. Once an agent changes the prompt of a task you made, or lets a webhook fill it in, its runs count as messages from an agent.

## Overview

With several leads you do not have to open each one. The first button above the thread list opens the overview, from all your leads and all machines in this app. On the web and desktop, it is also in the command palette. While something waits for you, the button is a question mark with a number.

It has these parts, and leaves out the empty ones:

- **Needs you:** every open question and approval. See [below](#everything-that-waits-for-you).
- **Blocked:** a thread that failed, or whose own pull request has conflicts, failed checks or requested changes, with the reason. It stays here after you have looked at it, until it is put away (settled). A thread that is already working on it is not here.
- **Leads:** one line for each lead: how many of its threads work, whether something is ready to merge, or until when you snoozed it. A settled lead shows only while its threads still work.
- **Finished in the last 24 hours:** threads whose pull request was merged, and threads that were settled. A failed thread is marked as **Failed** here once it is settled, by you or by itself.
- **Machines that can't be reached:** each with its open leads. What those leads do now is unknown, so it does not say.

A thread shows once, in the first part that fits. Select it to open it. Back returns to the overview where you left it. A long part shows 10 threads, and **Show all** brings up the rest. Threads that you hide by tag are left out, except in **Needs you**.

## Everything that waits for you

The overview begins with every open question and approval, the oldest first.

- **Answer there.** It is the same card as in the lead, so your answer counts the same and the card leaves both places, on all your devices.
- **Go to the question.** Select the card's heading, the one with the small arrow. It opens the thread that asks, where the question was asked, with the card open below. The place is marked for a moment. If it is far back, the conversation loads up to it. Back returns to the list where you left it.
- **Open the lead.** Its name is above each card. The card itself names the thread that asks, unless the lead asks.
- **How long it waits.** At the right above each card, such as 5m or 3h. On the web and desktop, point at it for the exact time.
- **Leave and come back.** An answer you typed but did not send is still there, in the list and in the lead, until you reload or close the app. Selecting an option replaces what you typed.
- Questions from threads without a lead are in the list too. When an agent started such a thread, that agent gets its questions first, as before.
- The number counts what the list shows, one for each question or approval. A thread with two open questions counts as two.
- A question that cannot be shown is never left out. Its card says why: the thread could not be loaded (**Try again** loads it once more), or only the thread itself can show the question. **Open thread** takes you there.
- A pull request that is ready to merge does not count as waiting for you.

## Snooze a question

To answer later, select the clock on a question or approval, in the lead or in the list of everything that waits, and choose until when. The choices are 5, 15 and 30 minutes, then the ones for snoozing a thread.

- The question leaves your cards, the list and the count on all your devices, and its notification goes too. A lead with nothing but snoozed questions no longer shows that it needs you.
- **Find it again.** “1 snoozed” above the message box of the lead, and in the overview below what waits now, opens it. You can answer it there, choose another time, or select **Wake now**. Questions the thread was told about say **Thread told** there. When only snoozed questions are left, a clock takes the place of the question mark above the thread list.
- When the time is up, the question comes back and notifies you once more.
- Once it is answered or withdrawn, the snooze is gone as well.
- **Snooze only (default):** picking a time directly puts the question away without telling the agent. It waits as before. An agent that asked with its own question tool stands still until you answer.
- **Snooze and tell thread:** in the same clock menu, choose **Snooze and tell thread** and pick a time. T3 Code sends the thread one notice saying you postponed the question, that this is not an answer (neither yes, nor no, nor the recommended option), and to continue with work that does not depend on it. The question stays open in the Snoozed area, and your later answer still reaches the thread as a message, even if it carried on or finished meanwhile. Changing the time or waking it early sends no further notice.
  - This choice is available for non-blocking question cards (`ask_user`). Approvals, waits without a question, password or link cards, and blocking questions from an agent's own tool keep **Snooze only**.
- Opened by itself, a thread still shows a question its agent cannot go on without.
- You cannot snooze a wait without a question, such as a sign-in or a workflow, or a card that asks for a password or key. A thread with more than eight open questions, or very long ones, shows all of them, and they cannot be snoozed.

## Get a notification when a lead needs you

T3 Code can tell you when something under a lead waits for you: on the computer you use, or on your iPhone when you are not at one. It does not need T3 Connect.

**On your computer,** the desktop app does this from the start. The switch is **Notify me when a lead needs me** in **Settings → General → Notifications**, and applies to that computer only. In a browser it starts switched off, and the browser asks for your permission. It needs an HTTPS address. Selecting a notification opens the thread that asks, at its question. When several things wait, it opens the lead or the list.

**On your iPhone,** it also works while the app is closed:

1. In the app, open **Settings → Notifications** and turn on **Notify me when a lead needs me**. The switch covers all your servers.
2. Select **Send a test notification**. For each connected server it says whether the notification was sent, or what is missing.

If you do not see a switch, no connected server has the feature. On the iPhone, the screen names the servers that cannot notify you yet. Whoever runs the server adds `lead_push` to `T3CODE_FEATURE_FLAGS` and restarts it.

### Where it appears

- **On the computer you used last,** while you use it. In the desktop app, activity anywhere on that computer counts while it is awake and unlocked; in a browser, typing, clicking, scrolling or moving the mouse in T3 Code counts. An app that is only open does not. If you used T3 Code on your phone after that, or answered on a notification there, your phone gets it, also once it is locked.
- **On a shared computer,** turn on **Only count this computer while I use T3 Code** in the desktop app, under **Settings → General → Notifications**. Then games, videos or other people using it do not bring notifications there, and about 3 minutes after you last used T3 Code on it they go to your iPhone or another computer you use.
- **On your iPhone** when you are not at a computer: after 3 minutes without input, or about a minute after the app closed, the laptop went to sleep or the connection was lost. It also goes there when you used the iPhone app last.
- **It follows you while it waits.** Once you use another computer, or open T3 Code on your iPhone or answer something there, it moves there, usually within half a minute and at most about 45 seconds, and disappears from the first computer. A short glance at the phone or the other computer does not move it when you come back within about 15 seconds. When you switch back and forth between two computers, it moves once and then stays until you have been away from that computer for 3 minutes. On the iPhone it stays.
- **When you just leave,** it moves to the iPhone after those 3 minutes. It does not if the question was answered or taken back.
- When the computer does not show it, for example because its system blocks notifications, the iPhone gets it at once.
- When Apple or Expo refuses it for the iPhone, it goes to a computer.
- When it has no iPhone to go to and no computer is connected or can show it, T3 Code keeps it while it waits for your answer. It appears as soon as another computer connects, and a computer that could not show it is tried again every few minutes.
- Without an iPhone set up, it appears on a connected computer even if you are away from it.

### Answer on the notification

On an iPhone with **Show the question** turned on, a question shows with its options, and you can answer it there without opening the app.

- **The options come first,** numbered like the buttons, so you see all of them without opening anything. Long names are shortened there and follow in full below.
- **iOS shows only the start of a long text,** also when you hold the notification, and you cannot scroll it. The notification says when that may happen. Tap it to read on in the app. On an Apple Watch you can scroll.
- Hold the notification or pull it down. **Reply** takes an answer of your own. **Option 1** to **Option 3** pick the option with that number in the text.
- **On an Apple Watch** you find the same buttons below the text when your iPhone passes the notification on, and Reply takes dictation. No T3 Code app is needed on the watch, but the iPhone has to be in reach. A double tap opens Reply and never picks an option.
- **With the T3 Code app on the watch,** tap the notification to read the whole question and answer it there. If it is answered somewhere else while it is open on the watch, it closes within seconds, or as soon as the watch has a connection again. Text you had entered but not sent stays there to read until you close it. If you open another question before you are done, **Previous question** brings the first one back with your text.
- **You need to be able to unlock the device.** iOS asks for Face ID or your code before any button works, because T3 Code cannot tell a harmless question from one like “Delete it?”.
- **In the app only:** options after the third, picking several options, questions with a code block or very long ones, questions that take no answer of your own, several questions at once, and approvals an agent's own tool asks for. The notification then says so, or has no buttons.
- **If the answer may not have arrived,** a new notification says so within a minute, with the same buttons. The server takes an answer only once, so giving it again is safe. If someone answered before you, it tells you that yours was not used. If the server cannot take the answer right now, it says that too, and you can answer again.
- Tapping the notification still opens the question, and dismissing it answers nothing.

Your answer goes straight from the iPhone to your server, over the addresses the app knows for it. For this the iPhone keeps a key that can only answer questions this iPhone got with buttons. It ends when you turn the switch off, revoke the iPhone's access or remove the server from the app.

If the iPhone is signed in through T3 Connect, its access lasts an hour and is renewed when you open the app. After that, notifications come without buttons until you open it.

### When it is handled

Once what a notification asks for no longer waits, it disappears from every device that shows it, without a sound. It does not matter where or how it ended: answered on another device or by an agent, taken back, or its thread settled, deleted or taken out of the lead. Opening a lead alone does not end it.

- **On a computer** it goes away at once while T3 Code runs there. After sleep or a lost connection, it goes away when the app is connected again. When you close the app, its notifications close too. What still waits comes back without a sound the next time you start it.
- **On your iPhone** T3 Code sends a silent message that takes it away. Apple may delay such messages or drop them, above all when you closed the app by swiping it away, in Low Power Mode, or after many in an hour. So the next notification from the same server takes old ones away too, and the app clears them each time you open it and it reaches the server.
- **“2 leads need you”** changes to the one that is left.

### What to expect

- **When:** once for each new question, approval or sign-in in a lead or below it. What you answer within a few seconds sends nothing, and several at about the same time become one notification. Finished work and threads without a lead send nothing. What waits already when you turn it on for your iPhone sends nothing there.
- **Not while you look at it:** with that lead open and in front of you, only its card shows.
- **Select it** to open the lead. On a computer it goes to the exact place where the question was asked, unless it is about several. When several leads wait, the list of everything that waits opens.
- **What it says:** the lead's name and the question, shortened if it is long. For an approval, or when several questions come together, it says “Needs you”. On the iPhone, the notification passes through Expo and Apple, so the question's text stays out of it unless you turn on **Show the question**. On a computer it does not leave the connection to your server.
- **Turning the iPhone switch off** works at once on every server the app reaches. A server it cannot reach may still notify you. The switch names it, and turns it off when the app next connects to it.
- After a server restarts, it no longer knows which device you used last, and waits up to a minute for your computers to reconnect before it uses the iPhone.
- Each server notifies you about its own threads. When a lead's thread runs on another machine, that machine sends the notification, provided the lead's own server has contacted it since it last started.
- While this is on for a computer, **Thread notifications** there leave out the questions of leads, so you do not get them twice.

An iPhone whose access you revoke gets no more notifications.

## When it is your turn

A lead comes back to you only when it has something for you.

- **Working:** its threads work and there is nothing new for you.
- **Active, marked unread:** it wrote to you, one of its threads or the lead itself asks something, or it failed. A turn it ends without a message to you is not marked and sends no notification. Reading it takes the mark off but leaves it in its place. It goes back to Working when it starts its next turn or you write to it.
- **Settled:** settle a lead to put it away while its threads go on. It keeps working: finished threads, messages from other agents, schedules and watched pull requests still reach it. It returns to Active when it writes to you, something needs your answer or it fails, and when you write in it.

You settle a lead between its turns, like any thread. It never settles by itself while a thread under it is open.

## Catch up after a break

Select **Catch me up** and the lead sends you a short summary: what needs you, what got done and what is still running, with links to the threads and pull requests. It begins with the period it covers, such as “Since last night, 23:40”. You find it in two places, and both give the same summary:

- **Above the composer,** when you come back to a lead after three hours or more and something happened in it.
- **At any time,** in the command palette, or on mobile in the menu behind the thread's title.

**The period** is your last real break from that lead, three hours or more, up to now. Each lead counts its own breaks, so a lead you open at noon still covers the night.

- Writing to the lead, answering its cards, wherever you do it, or looking in for a while does not use the period up. Only a summary that reached you does. One that fails or that you stop does not count, so ask again.
- The next summary starts at the last one, so nothing falls between two. If you were away again since, what happened in that break comes first.
- If you look in for less than three hours between two breaks, both count as one.
- In a lead you were never away from, it covers everything since the lead began.
- What you already answered or did yourself is left out or named as done.

**The offer above the composer** is the same on all your devices. It goes away when you use it, when you dismiss it, or four hours after you came back. Writing or answering cards leaves it there. After you dismiss it, the menu still covers that break.

- A lead that is working finishes that first. Your request waits in its queue.
- It is a normal message to the lead, so it uses tokens. Nothing runs until you select it.
- Coming back does not bring up the offer when the only news is from a thread you put under the lead on another machine.

## Let a lead check in by itself

A lead can report every few hours without being asked. Select **Check-ins** at the top of its thread list, or in the thread's menu, and choose how often: every 30 minutes, every hour, every 4 hours or every day. **Off** stops it, and is the default.

When a check-in is due, the lead looks at what changed since the last one. It writes to you only when something needs you, is at risk, has changed from what you agreed, or is a result you wait for, and only if it has not told you yet. New decisions come as cards. With no news you see nothing, apart from “Working” for a moment.

- **At night,** from 22:00 to 7:00, nothing goes out. The first check-in after 7:00 covers the night. The time zone is that of the device you last chose a pace on. To change it after a move, choose the pace again.
- **While the lead works or you talk with it,** the check-in waits until the lead is idle and your last message is 10 minutes old.
- **It costs tokens** like any turn, and more in a long conversation. T3 Code leaves a check-in out when nothing changed since the last one, when the lead wrote to you after the last change, and when none of its threads works, waits or asks. A lead with many busy threads almost always has a change, so choose a longer pace there.
- A lead you settled, snoozed or stopped, or whose last turn failed, does not check in.
- A check-in is one of your [scheduled tasks](./project-settings.md#scheduled-tasks-and-webhooks). There you can give the lead a wish of your own, such as “Only tell me about the release”: add it to the task's prompt. **Run now** asks at once, also when T3 Code would leave the check-in out.

## When reports reach the lead

Everything that is not from you is a report: a finished thread, a message from another agent, a pull request update, a scheduled task. A busy lead gets many, so T3 Code groups them.

- **While the lead is idle,** a report waits up to 2 minutes for others. They then arrive together, each with its sender's name. Until then the lead does not show as working.
- **While the lead handles reports,** a new one joins that turn. With an agent that cannot take messages during a turn, such as Grok, it waits for the end of the turn.
- **While the lead answers you,** reports wait until it is done, for 5 minutes at most.
- **Your messages always go first.** Failed work and questions from the lead's threads do not wait either.

Reports survive a restart of the server. When a turn fails because of the agent or the connection, T3 Code tries again after 2, 10 and 30 minutes. If the lead had already read the reports, it goes on from there and does not get them twice. Some cases need you:

- You stopped the lead. Its reports go out with your next message.
- The turn that failed was the lead's answer to you. Send your message again.
- The lead waits for your answer or approval.
- The agent has reached its usage limit and T3 Code is not set to resume by itself, or it needs you to sign in.
- Three tries have failed.

When you write straight to a thread under a lead, the lead learns what you wrote with its next turn. Nothing starts for it, and the lead does not take it for a message or an answer to itself. The eye button shows these notes. What you send from Discord, GitHub, Jira, Slack or Teams is not passed on. On a server that several people use, whatever any of them writes in the app counts as written by you. Guests of a shared lead do not see these notes. But a guest who may write can ask the lead about anything it knows, including what you wrote to its other threads, and sees what it answers.

To get every report as a turn of its own again, start the server with `lead_grouped_reports=false` in `T3CODE_FEATURE_FLAGS`.

## Long conversations

A lead can run for weeks, and a long conversation makes every step slow and expensive. To let a lead continue with a fresh context once it reaches about 200,000 tokens, open it and choose **Start fresh when it gets long** from its thread menu or the command palette. The same entry turns it off again. The change does not happen right away: until then, the lead's thread list says that it starts fresh later.

It is off until you turn it on for a lead. The thread, its link, history, threads, schedules and pull requests stay the same, and a line above the composer says when the lead writes its handover note and when it has started fresh. You can keep writing meanwhile.

Before that, the lead writes a **brief**. Open **Brief** at the top of the lead's thread list to read it, once there is one:

- the goal, your decisions and lasting wishes in your own words, rules and limits, when the work is done, and what is still open
- wishes of yours that another thread passed on, with who said so: they never count as your approval
- what the lead promised you and has not done yet; promises it put together are listed under the one they went into
- which of your lasting wishes about code are becoming a lint rule or test, and how far that is
- which lint rule or test enforces wishes that left the brief, once you agreed to that; if another thread passed on your yes, it says which one
- your messages the lead did not sort into those parts, in full

To correct the brief, tell the lead. The next brief has the correction.

- In a lead with a very long history, the first brief takes several rounds, one right after the other. The brief says how many of your older messages are still missing.
- The lead only changes over between turns, with nothing waiting and no question open.
- T3 Code checks each quote against your messages and keeps every decision, passed-on wish and promise until the lead says what replaced it, which other decision says the same, or that it is done. If the brief fails that check twice, the lead goes on with its old context.
- While it is on, `/clear` in the lead also starts from the last brief, if it has one.
- It works with every agent that reports how full its context is, such as Claude, Codex and Cursor. Others go on as before.
- A lead can have a limit of its own. Ask it, for example, to start fresh only at 350,000 tokens, or to go back to the usual limit. No lead goes above 60% of its model's context.
- In `T3CODE_FEATURE_FLAGS`, `lead_fresh_start=true` turns it on for every lead on the server, and `lead_fresh_start=false` turns it off for all of them, whatever their menu says.

## Quick add

Drop a thought or a screenshot into a lead without opening it. Quick add opens over what you are doing, and you are back there once you send.

- **Web and desktop:** press `mod+alt+k`, click the lightning button at the top of the sidebar, or run **Quick add to a lead** from the command palette. You can change the shortcut in **Settings → Keybindings**. It works while T3 Code is in front.
- **Mobile:** tap the lightning button above the thread list. To send a screenshot or text from another app, share it to T3 Code and choose **To a lead**.

Type or paste text and images. The lead you wrote to last is already picked, on any of your devices; with one lead there is nothing to pick. Settled leads are not listed.

- Closing the box keeps your text and the lead you picked for the next time.
- The message arrives like one you type in the lead. If the lead is busy, your **follow-up** setting decides whether it joins the running turn or waits for the next.
- If the lead's machine cannot be reached, the message waits on this device with its images and is sent once when the machine is back. See [Waiting messages](./waiting-messages.md).

## Threads on linked machines

A lead can start threads on a [linked machine](./remote-access.md). They join the same list, with the machine's name.

- **When this app is connected to that machine too,** its questions appear above the lead's composer and you answer them there.
- **When it is not,** the list still shows how the thread is doing and what it asks, but you cannot answer from the lead. Open it to read it and connect. You can also tell the lead your answer, and it passes that on in its own name. The stop button does not reach these threads; ask the lead to stop them. The sidebar row counts only threads on machines this app is connected to.

## Move a lead to another machine

Open the lead's menu and choose **Continue on another machine**. The lead arrives as a lead: with its brief, its open questions and their snoozes, its tags, pull requests and watches, its check-ins, and the messages that still waited.

- **Everything you typed goes along, and everything the lead told you.** Of the rest, the newest messages do. Before you start, the dialog says how many older ones stay, and whether files that Git ignores or pictures in messages stay too. The copy left behind keeps them and can still be read.
- **Threads that stay where they are follow it.** The lead lists them at its new place. One that still works goes on: its result and its questions reach the lead there, once. When it is idle, it points to the new place.
- **A thread that moves is found again too.** Its lead's follow-ups and stops go to where it is now.
- **If one of the machines is off,** the link follows when it is back. Until then the lead's list says which machine it waits for. The machine the lead came from passes on the results of work that was already running, so leave it on until that is done.
- **If two machines are not linked with each other,** the lead can see such a thread but not steer it. Link them to change that.
- **A thread you put under the lead yourself** follows it too. If its machine is not linked with the one the lead came from, an app of yours that is connected to all of these machines does it, so open one. Until then the lead's list says which machine it waits for.
- **It gets a new thread ID.** If a tool outside T3 Code gave the old ID a right, give it to the new one yourself.
- **Both machines need this version.** Otherwise the dialog tells you which one to update.
- **Check-ins and other scheduled tasks** that write to the lead move with it. Over a link with limited access, and for webhooks or tasks with a script, they arrive switched off.
- **If the connection breaks,** the move goes on from where it stopped. If the other machine is gone for more than a few minutes, the move gives up and the lead works on here. Only in the last step, when the lead may already have arrived there, does it keep asking until the other machine answers. So the lead never works in two places.
- **While it moves,** you cannot change its waiting messages. One that cannot start on the other machine, for example because its agent is not set up there, waits there on hold.

### Move its threads with it

The same menu entry moves a lead together with the threads under it. It works for a lead, for a lead under another lead, and for any thread that has threads under it. Choose the machine, then what goes along:

- **Just this lead.** Everything under it stays.
- **Also its threads on this machine.** This is chosen for you. Threads on other machines stay there.
- **All its threads, everywhere.** Threads on other machines go to the chosen one too, where their machine is linked with it.
- **Choose threads.** Tick the ones that should go.

The list below shows every thread with the machine it is on, where it goes or that it stays, and why one cannot move. The button says how many go. Nothing moves before you press it, and what the list shows is what happens. If a thread was added or changed while you looked, the dialog says so first. One that is added after the start is shown, but not moved. That includes threads on machines this app is not connected to, as far as the servers know of them. Those stay where they are. If a machine could not be asked, or its server is too old to say, the dialog tells you that there may be more.

- **All threads that move pause first.** Each finishes its current turn, with the subagents its agent still has at work, and starts no new one. This goes for leads too. Threads that stay are not paused. If threads move from several machines, each machine pauses and moves its own.
- **Then they move one at a time,** leads after their threads, and carry on there.
- **A thread that waits for your answer** keeps the others waiting. The dialog names it, and you can answer it in the thread as always.
- **Stop turns and move now** ends the turns that still run, if you do not want to wait. The dialog asks you first, because the agents lose what they are in the middle of. At the new place each is told so and carries on by itself.
- **What you send to a thread that is about to move** waits and moves with it, in order. If you stop its turn yourself, the message stays on hold at the new place until you send it.
- **An older server** does not pause its threads. There each one moves when its own turn ends, and the dialog does not offer to stop turns.
- **Finished threads stay finished.** Moving does not start a turn in them, with one exception: large files that Git LFS stores do not travel with the code. If a thread's folder has such files, its agent starts once at the new place to download them. This goes for leads too.
- **You can close the app.** The machines go on by themselves, also after a restart. Open the same menu entry again to see how far it is.
- **If the other machine is off,** the threads that have not moved work on, and the move goes on when it is back.
- **If one thread cannot move,** it stays where it is and still belongs to its lead. The list says why, and **Try again** moves just that one.
- **Stop** keeps everything that has not moved, and what waited there starts, except messages on hold. What has moved stays at its new place.
- **An agent can suggest it.** Its card then has **Move with its threads…**, which opens the same dialog. You decide what goes.

Archived threads stay behind, also one you archive while the others pause.

## Limits

- Cards need a server with this version on the machine where the thread runs. Until then, its agent asks with its own question tool, if it has one.
- A thread that was working when you made its parent a lead gets the card tool when its session next starts.
- To attach a file to an answer, open the thread that asks and answer it there.
- The lead's rules are sent with every message, which adds a little to each turn's token use.
- A message that starts with `/` goes to the agent without those rules.

## Turn it off

Start the server with `lead_threads=false` in `T3CODE_FEATURE_FLAGS`. The buttons and the lead view go away, and every lead behaves as a normal thread, also when you settle it. Nothing is deleted.

## Remove it when T3 Code ships its own

This feature belongs to this fork. A lead is a normal thread with the tag `fork:lead`, and its threads are ordinary [subagents](./subagents.md), so removing the feature needs no data migration.

1. Delete `apps/web/src/components/lead/`, `apps/{mobile,mobile-nitro}/src/features/lead-threads/`, `apps/{web,mobile,mobile-nitro}/src/state/leadThreads.ts`, `packages/client-runtime/src/state/{leadThreads,leadQuickAdd,leadQuickAddOutbox}.ts`, `packages/shared/src/{leadThreads,userCards}.ts`, `packages/contracts/src/{leadThreadRpc,mergeVerdictFork,leadPlaceFork}.ts`, `apps/server/src/peer/handoff/LeadHearsFork.ts`, `packages/source-control-github/src/server/mergeVerdictFork.ts`, `packages/client-runtime/src/state/{leadAsks,leadThreadMenu,needsYou,leadThreadUnread,leadCatchUp,leadCheckIn,leadRow,overview,leadBrief,leadCardFold,cardAnswers,cardAnswerState,cardAnswerStorage,instantAnswers,questionPlace,userCards}.ts`, `packages/client-runtime/src/work-log/agentAnswerFork.ts`, `apps/server/src/orchestration-v2/Lead*Fork.ts`, `apps/server/src/orchestration-v2/{UserCardAnswer,RepeatedQuestion}Fork.ts`, `apps/server/src/scheduledTasks/leadCheckInFork.ts`, `apps/server/src/mcp/{spawnGroupLeadFork,usersAnswerFork,AskUserTool,LeadFreshLimitTool}.ts`, `evals/lead-threads/`, their tests and this page.
2. Search `fork-seams.txt` for `lead-threads:` and `card-answer-box:` and remove the hook it describes from each file. Drop the line when nothing else is listed for that file. In `apps/mobile` and `apps/mobile-nitro`, also take the button for the overview out of `features/project-shortcuts/`.
3. Delete the scheduled tasks named “Check-in”, or they go on as normal tasks.
4. Run `vp run i18n:generate` in `apps/web` and `apps/mobile` to drop the unused strings.

To carry existing leads over to the official version, look for threads tagged `fork:lead`.
