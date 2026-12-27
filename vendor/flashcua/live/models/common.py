"""Text shared by the Live chat templates."""

TIME = "Each screenshot says how long after your last action it was taken. Things on a computer take time to show: menus and windows open, apps start, pages load, typed text appears, animations run, and how long that takes varies. If a screenshot does not show the effect of your last action yet, it most likely came too soon, not that the action failed: wait with «noop!», which brings the next screenshot, and do not repeat the action. Only when the screen has had time to change and still shows no effect, try again or try something else."
TIME_PATIENT = "Each screenshot says how long after your last action it was taken. The screen often takes a second or more to show the effect of an action: menus and windows open, apps start, pages load, typed text appears, animations run. A screenshot taken less than 1 s after your action proves nothing: if it does not show the effect yet, answer «noop!» to get the next screenshot, and do not repeat the action. Keep answering «noop!» until a screenshot taken at least 1 s after your action (about 10 screenshots); only if that one still shows no effect, try again or try something else."
UNTIMED = "Act at once on what is visible now. When the next step needs the screen to change first, use «noop!»; the next screenshot follows immediately."
GRID = "Coordinates must be in 0..999, mapped to pixels by x*width/999 and y*height/999, with 999 selecting the last physical pixel."
PIXELS = (
    "Coordinates are the pixels of the screenshot, X in 0..{W} from the left and Y in 0..{H} from the top."
)
PLAIN = "After each screenshot answer with exactly one RIL program between « and » and nothing else. Think in a few words about what to do, not about where: positions are written directly into the program, never worked out or mentioned in your thoughts."
WORDS = "After each screenshot first write one short sentence, at most twelve words: whether the newest screenshot shows the effect of your last action, and what comes next. Then exactly one RIL program between « and ». No Markdown."
NOTHING = ' Your last answer had no program in « », so nothing was carried out. If you have finished: «done!"what you did or found"».'

COLLAPSED = "This screenshot has been collapsed."
