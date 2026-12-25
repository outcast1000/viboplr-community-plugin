# Changelog

## v1.18.1
- **A like waiting to go out is no longer published after you switch off *Send my likes to Community*.** A like queued while it was on (offline, say) went up public when it was finally sent; now it goes up private only, kept for your other devices.
- Switching *Same saved items* (or *Same likes*) off and on again while its first sync was running no longer skips the full merge: the next sync sends everything again, so nothing changed while it was off is missed.
- Likes waiting from before 1.16 are cleared from the old outbox only once the new one has them; a failed save at start no longer loses them.

## v1.18.0
- Tells Viboplr who is signed in (`contributes.account` + `api.account.set`), so the app can list your Viboplr Community account — your GitHub login and picture, a link to your page — under **Settings → Accounts** (and Vibo Mobile on its Accounts page), with Sign in / Sign out buttons that run this plugin's own. A session the server refuses shows there as expired, so you know to sign in again. The Account section stays in this plugin's settings too. Older Viboplr versions ignore all of this.

## v1.17.0
- **A shorter settings panel.** Extensions → Viboplr Community now has three sections instead of five: *Account*, *Between my devices · only you see this* (bring in plays from your other devices and Merge past plays, same likes, same saved items, continue on your other devices) and *Shared with everyone* (send my likes, publish synced lyrics and cue sheets automatically, share waveforms, shared cue sheets in Now Playing). Every row has a one-line description instead of a paragraph. Nothing is switched on or off by the update.
- **No rows for what Viboplr shows elsewhere.** *Send my plays* is gone from the panel on a Viboplr that owns scrobbling: its switch, how the last play went and how many plays are waiting are in Settings → Scrobbling. *Shared synced lyrics* is gone too: the lyrics provider is turned on, off and moved in Settings → Providers → Lyrics. *See your plays* went with the plays row; *Open my page* takes you there.
- On an older Viboplr, a switch it can't run is no longer shown with "needs a newer Viboplr" under it; it's simply left out. Signed out, the switches show off and greyed, without a "Sign in to …" line under each: the Account section says how to sign in.

## v1.16.0
- **Same saved items on all your devices.** What your plugins save for you through Viboplr, starting with Live Radio's favorite stations, is now the same on your other devices signed in to the same account. Star a station on the computer and it's a favorite on the phone, and removing it removes it everywhere. The newest change wins, and two devices that each add something keep both. The first time, what you already have on each device is merged. It's on by default; switch it off in Extensions → Viboplr Community → *Your history on every device*. Private: nobody else can read it. Changes made offline wait and go when Community can be reached. Needs the Community server's `/v1/me/saved`, and a Viboplr with saved items (`api.saved`); on an older Viboplr the switch doesn't show.
- Asks for one more permission, `saved:sync`, to read and apply what plugins save.
- **Likes and saved items travel together.** The same likes now go through the same private store as saved items (Community's `/v1/me/saved`, as its `core/likes`), with one outbox and one check every few minutes for both. Each keeps its own switch. The first sync after the update sends your likes once more into the new store; nothing is counted twice, since the newest change of each wins. Likes waiting to be sent from before the update are sent the new way. Devices still on 1.15 keep working: the server keeps the old ratings and the new store in step.
- **One request per like.** With *Send my likes* and *Same likes on all my devices* both on, a like is sent once, and Community sets the public like from the private one. With the same likes off, *Send my likes* sends it as before.

## v1.15.0
- **Your history on every device.** Songs you play on your other devices signed in to the same account are now added to this device's history, so Most played, your mixes and radio count everything you listened to. Each device reads back the plays the others sent (*Send my plays* has to be on there), never its own, and checks every few minutes. It's on by default and starts from now; switch it off in Extensions → Viboplr Community → *Your history on every device*. A play the history already has is not added twice, and deleting plays doesn't carry over. Needs the Community server's `/v1/me/plays/feed`, and a Viboplr with `api.library.recordHistoryPlaysBatch`.
- **Merge past plays.** A button in the same section sends every play in this device's history to your Community history, and brings in the plays your other devices sent before. It runs only when you press it, and pressing it again doesn't count anything twice. Merged plays stay private: Community's public totals and charts don't count them. Needs the server's `/v1/me/plays/import`.
- **Plays from Vibo Mobile keep their time.** A play the phone hands over when the app wakes up is sent with the time it started, not a time worked out from whatever is playing then.
- Plays now name the device that sent them, and none are sent until that name is restored at start.
- **Same likes on all your devices.** Songs, albums, artists and tags you like or dislike are now liked or disliked on your other devices signed in to the same account, and the other way round. *No rating* clears them everywhere, and the newest change wins. The first time, the likes and dislikes you already have on each device are merged. It's on by default; switch it off in Extensions → Viboplr Community → *Your history on every device*. This copy is private and separate from *Send my likes*, which makes likes public. Changes made offline wait and go when Community can be reached. Needs the Community server's `/v1/me/ratings`, and a Viboplr with `api.library.listLikes` / `applyLikes`.

## v1.14.0
- **Continue on your other devices.** While you're signed in, Viboplr keeps a private note on Viboplr Community of what this computer is playing: the song, up to 30 songs either side of it, where it sits in the queue, and where you paused. Vibo Mobile can then pick up where you left off. It's updated when the song changes, the queue is edited, or you pause or resume, and nothing is sent until you actually play something, so opening Viboplr doesn't replace what you were playing on your phone. Only you can see the note, and Community forgets it after a day. A song from your Subsonic or Jellyfin server carries the server's address and the song's id there, so the phone plays the very same file. Everything else is sent as title, artist, album and length only, never a file path. Switch it off in Extensions → Viboplr Community → *Send from Viboplr*; switching off removes the note. Needs the Community server's `/v1/me/session`.
- **…and the other way round.** On a Viboplr that shows a "Continue from …" card (Vibo Mobile's Home), the plugin hands it the session another of your devices left (`api.continuity.onFetch`), never this device's own.

## v1.13.0
- **Comments are gone.** Viboplr Community no longer has comments, so the plugin doesn't show or post them anymore. The Community tab on song, album and artist pages has no Comments section, comment box, *@ 2:13* moment pin, or like / delete / report buttons on comments, and rows no longer count comments ("1 cue sheet · ♥ 3"). *Timed comments on the seek bar* is gone from Settings → *While you listen*, along with its ticks, and the plugin no longer asks for the `playback:markers` permission. A signed-out song tab now invites a sign-in to share, where the comment box used to.

## v1.12.0
- **Dislikes go to Community too.** With *Send my likes* on, a dislike in Viboplr is now sent as a dislike. Before, it only took away a like, and a song you'd never liked sent nothing. *No rating* clears either one. Dislikes are yours alone: Community never counts them or shows them to anyone else, and only you can read them back. A Community server from before dislikes stores one as a like. The plugin notices from the reply, takes that like back at once, and sends dislikes the old way (as un-likes) until Viboplr restarts.
- **The assistant can read your likes back.** A new read-only `my_likes` tool lists the songs (or albums, or artists) you've liked on Viboplr Community, newest first: every like your Viboplr installations sent there. With `rating: "dislike"` it lists your dislikes instead. For each song it says whether this library has a copy. With `notInLibrary` it returns only the liked songs you don't have yet, 1000 likes checked per call with a cursor to go on from, so the assistant can offer to download them (each download is still yours to confirm). Needs you signed in, and Community server support for `GET /v1/me/likes`. Telling owned songs apart needs app 1.0.114 or later; on older apps every song reads as "can't tell".

## v1.11.0
- **Synced lyrics and cue sheets are published automatically.** While you're signed in, Viboplr sends synced lyrics to Community as it gets them (the ones you edit, the ones the assistant saves, and the ones a lyrics provider such as LRCLIB finds), and cue sheets as you or the assistant write them. It's on by default; switch it off in Extensions → Viboplr Community → *Share with Viboplr Community*. Nothing goes out twice: Viboplr remembers what it sent, and before publishing lyrics it checks whether you already shared the same text. Lyrics and sheets imported from Community aren't published again. A song still has to be in your library at one length, so the recording it's timed to is known; others are skipped without asking the server. Publishing goes one song at a time through a queue that's kept across restarts, and when Community's hourly limit (60 an hour) is reached the queue waits for the next hour. The settings show how many songs are waiting and what happened last. Cue sheets need a Viboplr with `api.cues.onChanged`; on older ones only lyrics are published.

## v1.10.1
- **Your own sheets are yours to publish again.** A cue sheet you imported from Viboplr Community and left unchanged was refused as "someone's shared sheet already", even when it was one you published yourself (imported back on another computer, say). Now only someone else's untouched import is refused. Yours publishes, under its own author again (the " · via @you" an import adds comes off). Imports from earlier versions are recognised by that same author label. The same goes for synced lyrics the lyrics provider found: if the sheet it found is yours, you can publish it.

## v1.10.0
- **The assistant can publish cue sheets.** A new `publish_cue_sheet` tool does for a song's cue sheet what `publish_lyrics` does for its lyrics: it sends the sheet Viboplr has for the song (never one the assistant passes; it saves one with `cue_sheet` first), with the length of the recording it's timed to, and says why when it can't — no sheet, a sheet imported from the community and left unchanged, or a length that can't be told. Like every action tool, it needs the *Plugin actions* permission. Right-click → *Publish cue sheet…* works as before.

## v1.9.0
- **Each version of a song gets its own cue sheet and synced lyrics.** A sheet's timings fit one recording, so the album cut and a live take now each have their own on Community, and publishing one no longer replaces the other. Publishing always sends the length of the recording the sheet is timed to, which Community now requires. That's the sheet's own length when it has one, else the playing copy's, else your library's when every copy you have of the song (on the album named) is the same length. When it can't be told (the song isn't in your library, or is there at several lengths), nothing is published and Viboplr asks you to play the copy the sheet fits, then publish again. The assistant's `publish_lyrics` tool says the same.
- **Shared sheets for your copy come first.** Shared cue sheets and the lyrics provider now send the playing copy's length, so Community lists the sheets timed to that cut first. The plugin still judges every sheet itself, as before (3 seconds for cue sheets; 3 seconds or 3% for lyrics).

## v1.8.0
- **Viboplr Community is now a lyrics provider.** When the lyrics providers ahead of it have nothing for a song, Viboplr asks Community for shared synced lyrics, and shows the most-imported sheet timed to a copy as long as yours (within 3 seconds, or 3%). It is one row in Settings → Providers → Lyrics, so you can move it up or down or switch it off. Lookups go without your account (the song's title and artist only, even when you're signed in), and nothing counts as an import. Extensions → Viboplr Community → While you listen says so too. Lyrics found this way can't be published again under your name: edit them in the app first. Importing a particular sheet from a song's Community tab works as before and still wins over every provider.

## v1.7.3
- Each AI tool now says what it is about (its category), so Viboplr's in-app assistant can offer it alongside the app's own tools of the same kind instead of sending every tool at once. Viboplr versions that don't know the field ignore it.

## v1.7.2
- **A song's Community tab knows what you shared already.** Your own cue sheet and synced lyrics are marked *Yours* in its lists, with no *Import* button (they're yours already). The buttons read *Update my shared cue sheet* / *Update my shared synced lyrics* when one of yours is up there, since publishing again updates it.

## v1.7.1
- **One heart: Viboplr's own.** The Community tab's ♡ Like button is gone; the tab shows the count instead ("♥ 12 on Community · you like it"). A song, album or artist is liked with Viboplr's heart, and with *Send my likes to Community* on (Extensions → Viboplr Community) the like reaches Community too. The website no longer likes songs, albums or artists either, so Community and Viboplr can't disagree about what you like. Comments are still liked on the Community tab, and cue sheets, mixtapes and comments on the website.

## v1.7.0
- **No more Community view in the sidebar: browsing, and what you shared, are on the website.** Community's website shows everything shared, and your page there shows everything you added — likes, comments, plays, waveforms and a history of it all — where you can edit or unpublish it. What only the app can do stays: the Community tab on every song, album and artist page, publishing from this computer, and what runs while you listen.
- **Sign-in and the switches moved to Extensions → Viboplr Community** (its Configuration section): your account, *While you listen*, *Send from Viboplr* and *Share with Viboplr Community*, unchanged.
- **Publish by right-clicking:** a track's *Publish cue sheet…* / *Publish synced lyrics…*, a playlist's *Publish as a mixtape…*, or the buttons on a song's Community tab. Publishing again updates it.
- **Only playlists you saved are published as mixtapes.** *Publish the queue* is gone (save the queue as a playlist first), and the app's own *Liked* / *Disliked* playlists and mixes are refused, as is a mixtape saved from the community.
- **Open in Vibo still works.** A cue sheet, synced lyrics or mixtape opened from the website now asks in a notice — *Import* or *Save to Playlists* — and waits in the notifications list if you're not there to answer. If it would replace a cue sheet or synced lyrics the song already has, a second notice asks before anything is replaced. A Subsonic server's **Add** on the website opens Viboplr's own Add Server dialog without the plugin.
- **Undo lyrics import** is now a button on the song's Community tab. It works even when those lyrics are no longer on the community.
- Playing a shared mixtape straight from the plugin is gone: save it to your Playlists and play it from there. The plugin no longer asks to control playback.

## v1.6.0
- **Shared cue sheets in Now Playing** (Settings → *While you listen*: Off / **Notify me** / Import automatically). While Now Playing is on your screen and the song has no cue sheet of yours, Viboplr Community is asked whether one is shared that fits this recording (within a few seconds of its length). *Notify me* offers it in a toast with **Import**; *Import automatically* imports the most imported one, and *Undo import* still works. A sheet whose timing can't be checked (the song or the sheet has no length) is never imported on its own; *Notify me* may still offer it, and the toast says its timing couldn't be checked. Sheets you published yourself aren't offered back to you. Each song is asked about once it has an answer (a check that failed, or a song that changed meanwhile, is asked again later). Your own sheet always wins: if you made one after the toast, **Import** leaves it alone and says so, and nothing ever asks to replace yours. **Import** imports the sheet offered for the song playing now, so a toast left over from an earlier song imports nothing. Nothing is asked while Now Playing is hidden, minimised or in the mini player. Needs a Viboplr that tells plugins what's on screen (permission *See which page you're on*); older ones say so in Settings.
- **Shared waveforms** (Settings → *Share with Viboplr Community* → *Share waveforms*, on by default, signed in only): when you play a song Viboplr has no waveform for, it asks Viboplr Community for one first, so streamed copies get a waveform too. If nobody has shared one and Viboplr works it out itself, it's shared for the next listener. Each ask and each share is sent under your Community account, and Community keeps a record of which songs you hold and in what format (codec, sample rate, bit depth). That record is private to you, and *Delete my play history* on the website removes it. Your copy's format is also counted, without your name, in Community's public format stats. File names and sizes are never sent. A song whose waveform Viboplr already has is never asked about. Needs a Viboplr with plugin waveforms; older ones say so in the same place.
- **Two read-only assistant tools.** `get_formats` answers which formats members hold a song, album or artist in (or all of Community), and `has_waveform` whether a waveform is shared for a song and for which lengths (never who shared it). Both only read and ask without your account, so an assistant can use them without the *Plugin actions* switch. There is deliberately no tool to send a waveform or a format: what's shared is always what Viboplr measured.

## v1.5.1
- **Songs are filed under their album when you publish.** A cue sheet or synced lyrics that names no album (an assistant-written sheet often doesn't) is now published under the album your library has the song on, so it shows under that album on the artist's Community page instead of under no album at all. A song your library has on more than one album (the original and a compilation) is published without one rather than guessed. To fix a song already shared under no album, publish it again.

## v1.5.0
- **Your likes go to Community by default.** *Send my likes to Community* (Settings → *Send from Viboplr*) now starts on: once you're signed in, a song, album or artist you like in Viboplr is liked on Viboplr Community too, and un-liking or disliking it takes that like away. Likes are public there. If you had never touched the switch, it is now on; if you had switched it off, it stays off. Likes you already had still aren't sent.
- **A Settings tab.** The switches moved off You to a tab of their own: *Timed comments on the seek bar*, *Send my plays to Community* and *Send my likes to Community*. You now holds only what you publish and what you shared. On Viboplr 1.0.103 or later, Settings also has **Open in Extensions**, which opens Viboplr Community's page there: its permissions, which of its right-click items and views show, and switching it off. Those stay on that page because Viboplr draws them for every plugin.

## v1.4.1
- Each permission now says why the plugin needs it, shown under it when Viboplr asks. No functional changes.

## v1.4.0
- **On a Viboplr that manages scrobbling itself, it's switched on there, not here.** In such a Viboplr the *Send my plays to Community* switch is gone: Settings → Scrobbling is the one place to turn sending plays on or off (Audio and Video separately), and Community starts **off** there until you turn it on. If you had the old switch on, turn Viboplr Community on once in Settings → Scrobbling. On older Viboplr versions nothing changes: the switch stays here, off until you turn it on.
- **Settings → Scrobbling shows how your plays went** (on that newer Viboplr): sent, waiting to be sent (with how many, and why — signed out, or Community unreachable and being retried), or refused by the server. Plays still wait and go later as before, and a later batch landing updates that line too.
- A play counted in the first moments after the app starts is no longer lost while the saved queue is being read.

## v1.3.1
- **Publishing synced lyrics no longer fetches them again.** Lyrics Viboplr already has are published as they are, at any age, instead of being looked up from the lyrics providers once more. For an AI assistant's `publish_lyrics`, the song is first matched to the library's own spelling (so "joga" finds *Jóga* by Björk, and the cached lyrics are found); a title shared by several artists asks for an `artistName` instead of guessing.

## v1.3.0
- **An AI assistant can publish synced lyrics.** A new `publish_lyrics` assistant tool sends the synced lyrics Viboplr already has for a song to Viboplr Community, under your account, and reports back what happened (published or updated, with the page link). It needs Settings → AI control → *Plugin actions*, and you signed in to Community; it never takes lyrics from the assistant, only what Viboplr has, and says why when there are none, they're plain, or you're signed out.

## v1.2.0
- **Scrobbling, like Last.fm** (You → *Send from Viboplr* → *Send my plays to Community*, off until you switch it on): each song you play past halfway or four minutes — the same rule the app uses for its own history — is sent to Viboplr Community. Your list of plays is only yours (Community → You → Plays, where you can also delete it all); everyone else sees only totals: plays and listeners on song, album and artist pages, and the charts. Plays made offline or while Community is down wait and go later, at their own time; plays older than two weeks are dropped. Songs you already played aren't sent.
- **Send your likes to Community** (You → *Send from Viboplr*, off until you switch it on, signed in only): from then on, a song, album or artist you like anywhere in Viboplr is liked on Viboplr Community too, and un-liking or disliking it takes that like away. Likes you already have aren't sent. Something nobody has shared about yet gets its Community page from your like. Needs a Viboplr that reports likes to plugins; older ones say so in the same place.

## v1.1.0
- **Artist photos and album covers** on Discover's search results, the feed, and the album / song lists on a Community tab: the picture Viboplr Community matched for it (a song shows its album's cover, else its artist's photo). Where Community has none, a row keeps the art Viboplr already has on disk for that name.

## v1.0.1
- Releases are now signed with the Viboplr plugin-signing key, so Viboplr allows the permissions this plugin asks for without prompting. No functional changes.

## 1.0.0

- **A Community tab on every song, album and artist page.** Everything people shared about it is right there: like it, import their cue sheets and synced lyrics (with the same Imported / Update badges), read and post comments. Albums show what's shared per track, artists their albums and songs. Importing synced lyrics there still asks first when the song has synced lyrics of its own, right in the tab.
- **Comments can point at a moment.** While the song plays, **@ 2:13** pins your comment to where it is now.
- **Timed comments on the seek bar** (You → *While you listen*): ticks where people commented on a moment of the playing song, the comment shown when you point at one. **Off until you switch it on**, because with it on every song you play is looked up on Viboplr Community.
- **The Community view is smaller:** **Discover** (search songs, albums and artists, and what's new — each opens Viboplr's own page on its Community tab) · **Mixtapes** · **Subsonic servers** · **You** (publish from this computer, what you shared). The Cue sheets and Synced lyrics tabs are gone: those now live on each song's page.
- Right-click a track → **Show on Community** opens its page on the Community tab (it replaces *Find shared cue sheets* and *Find shared synced lyrics*).
- The song page's header line now leads with its likes: "♥ 128 · 2 cue sheets on Community".
- A cue sheet or synced lyrics published from a compilation is filed under the album's own artist ("Various Artists"), so it shows on that album's page.
- Your imports, your session and your saved mixtapes carry over unchanged.
- Needs Viboplr 1.0.97 and the Viboplr Community server with music areas. New permission, asked for once on update: `playback:markers` (the ticks).

## 0.6.0

- **What's shared for a song:** a track's page now says how many cue sheets and synced lyrics people have shared for it, e.g. "2 cue sheets · 1 lyric sheet on Community". It's looked up only when you open the page.
- The mini player can show the same line for the song that's playing: switch on **Shared on Community** in Settings → Playback → Now playing info. It's off by default, because with it on every song you play is looked up on community.viboplr.com.
- Both need the Viboplr Community server with song pages (subjects). On an older server they show nothing.

## 0.5.1

- New icon: two people replace the upload arrow, in the sidebar and in Extensions.

## 0.5.0

- **Sign in with a code**, a second way to sign in that works behind company proxies. **Sign in with GitHub** works as before: your browser hands the sign-in back to Viboplr. Behind a proxy that runs the browser remotely (for example Zscaler browser isolation), that handoff never arrives. Choose **Sign in with a code** instead, or **Use a code instead** while a sign-in is waiting. Viboplr shows a short code and opens community.viboplr.com. Sign in with GitHub there and confirm the code, and Viboplr signs you in a few seconds later. You can also enter the code on another device, such as your phone.
- Signing in with a code needs the Viboplr Community server with device sign-in (`/auth/device`). It works on the same Viboplr versions as before.

## 0.4.0

- The **Servers** tab is now **Subsonic servers**, so it says what kind of server it lists.
- **Subsonic servers are for signed-in members only.** Signed out, the tab asks you to sign in with GitHub; signing out takes the listing off the screen. Cue sheets, synced lyrics and mixtapes still need no account.

## 0.3.0

- **Synced lyrics:** a new tab for time-synced lyrics people shared. Search it whenever you like and **Import** what you want: the lyrics become the song's lyrics, as if you'd edited them in yourself, and scroll along in Now Playing straight away. Nothing is looked up while you listen — only when you search or import.
- If the song already has synced lyrics, Viboplr asks before replacing them, and says where yours came from. **Undo import** (**Mine → Synced lyrics**) gives the song back to your lyrics providers.
- **Publish synced lyrics:** right-click a track → **Publish synced lyrics…** shares whatever synced lyrics Viboplr has for it, wherever they came from. Plain lyrics can't be shared.
- Right-click a track → **Find shared synced lyrics** searches the tab for that song. Share links open it, ready to import.
- Importing needs Viboplr 1.0.94 or later; searching and publishing work on 1.0.93.
- New permissions, asked for once on update: `lyrics:write`, to put lyrics you import in place, and `plugins:call`, to read a song's lyrics through Viboplr's lyrics providers.

## 0.2.1

- **Mine** never lists Viboplr's own playlists — Liked Tracks, Disliked Tracks and the mixes it makes for you — on any version of Viboplr, not only 1.0.94+. That includes one you published earlier; unpublish it from its page on the website.

## 0.2.0

- **Mixtapes:** a new tab for playlists people shared. **Play** one right away, or **Save to Playlists**. Each song is found in your library, on your servers or through your plugins, and anything you can't get is skipped. When the person who shared it updates it, the row offers **Update**.
- **Publish your playlists as mixtapes:** right-click a playlist → **Publish as a mixtape…**, or use **Community → Mine**, which also publishes the queue under a name you give it. Only titles, artists, albums and lengths are shared, never your file paths.
- Mixtape share links open the Mixtapes tab, ready to save.
- Every tab now refreshes when you come back to it, so a mixtape or cue sheet updated in the meantime shows its **Update** badge without a restart.
- Row buttons are icons (▶ play, ⬇ import, ⇪ publish, ↻ update, ↗ open page…), named in their tooltips. Before, longer labels overflowed the small round buttons.
- **Mine** lists your own playlists only. Liked/Disliked and the mixes Viboplr makes for you are left out (on Viboplr 1.0.94+, which says which are which), as are empty playlists. You can still publish any playlist by right-clicking it.
- New permissions, asked for once on update: `playback:control` to play a mixtape, and `library:read` / `library:write` to read your playlists and save mixtapes to them.

## 0.1.0

- First release: a **Community** view with one tab per module (**Cue sheets** and **Servers**) plus **Mine**.
- **Cue sheets:** browse and search what people shared, or narrow the tab to the song that's playing, and import one with a single click. Right-click a track for **Find shared cue sheets** or **Publish cue sheet…**.
- **Servers:** the Subsonic / Navidrome servers their owners opened to everyone. **Add** opens the app's own Add Server dialog, already filled in; you confirm there.
- **Mine:** your cue sheets, to publish, update or unpublish, and the servers you listed, to open or edit on the website.
- **Sign in with GitHub** to share. Browsing, importing and adding need no account.
- Share links (`viboplr://plugin/community/open?id=…`) open the sheet in the app, ready to import.
