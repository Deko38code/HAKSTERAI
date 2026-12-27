"""Check the Mac input mapping and the recording indicator on synthetic frames."""
import json
import unittest

from PIL import Image

from deepseek import mac_policy as policy


SHOT = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="screenshot">\n\n</｜DSML｜ invoke>\n</｜DSML｜ calls>'
CLICK = ('<｜DSML｜ calls>\n<｜DSML｜ invoke name="left_click">\n'
         '<｜DSML｜ parameter name="coordinate" string="false">[57, 26]</｜DSML｜ parameter>\n'
         '</｜DSML｜ invoke>\n</｜DSML｜ calls>')
TYPE = ('<｜DSML｜ calls>\n<｜DSML｜ invoke name="type_text">\n'
        '<｜DSML｜ parameter name="text" string="true">San Francisco</｜DSML｜ parameter>\n'
        '</｜DSML｜ invoke>\n</｜DSML｜ calls>')
KEY = TYPE.replace("type_text", "press_key").replace('"text"', '"key"').replace("San Francisco", "enter")


def dotted_screen():
    image = Image.new("RGB", (1280, 736), "white")
    image.paste((0, 0, 0), (0, 0, 1280, 24))
    image.paste((95, 87, 248), (1266, 10, 1271, 15))
    image.putpixel((1264, 13), (10, 8, 24))
    return image


class CornerDotTest(unittest.TestCase):
    def test_clears_only_the_dot_on_black_at_capture_scale(self):
        for scale in (1, 2):
            image = dotted_screen()
            image.paste((255, 255, 255), (1248, 7, 1260, 16))
            reference = image.copy()
            reference.paste((0, 0, 0), (1264, 10, 1271, 15))
            size = (1280 * scale, 736 * scale)
            image = image.resize(size, Image.Resampling.NEAREST)
            self.assertTrue(policy.mask_corner_dot(image))
            self.assertEqual(image.tobytes(), reference.resize(size, Image.Resampling.NEAREST).tobytes())
            self.assertFalse(policy.mask_corner_dot(image))

    def test_leaves_other_screen_content_alone(self):
        for color, box in [
            ((32, 32, 32), (1248, 0, 1264, 24)),
            ((255, 255, 255), (1272, 12, 1276, 13)),
            ((255, 140, 0), (1266, 10, 1271, 15)),
            ((0, 0, 0), (1266, 10, 1271, 15)),
        ]:
            image = dotted_screen()
            image.paste(color, box)
            before = image.tobytes()
            self.assertFalse(policy.mask_corner_dot(image))
            self.assertEqual(image.tobytes(), before)


class MacPolicyTest(unittest.TestCase):
    def test_shortcuts_pixel_commands_and_answers(self):
        def send(name, **args):
            return policy.command(name, args, (64, 32))
        self.assertEqual(send("press_key", key="Command+Space"), "«key!cmd,space»")
        self.assertEqual(send("press_key", key="cmd++"), "«key!cmd,plus»")
        self.assertEqual(send("press_key", key="cmd+shift+plus"), "«key!cmd,shift,plus»")
        self.assertEqual(send("press_key", key="cmd+,"), "«key!cmd,comma»")
        self.assertEqual(send("key_down", key="W+ArrowRight"), "«keydown!w,right»")
        self.assertEqual(send("key_up", key="shift"), "«keyup!shift»")
        self.assertEqual(send("key_up", key="all"), "«keyup!»")
        for key in ("all", "cmd+s»«click!1,1", "cmd+cmd", " "):
            with self.assertRaises(ValueError):
                send("key_down", key=key)
        self.assertEqual(send("drag", start=[0, 1], end=[63, 31]), "«drag!0,1,63,31»")
        self.assertEqual(send("scroll", coordinate=[3, 4], steps=2), "«scroll!-2,3,4»")
        self.assertEqual(send("right_click", coordinate=[3, 4]), "«right!3,4»")
        self.assertEqual(send("double_click", coordinate=[3, 4]), "«double!3,4»")
        self.assertEqual(send("move", coordinate=[3, 4]), "«move!3,4»")
        self.assertEqual(send("done", message="yes"), '«done!"yes"»')
        self.assertEqual(send("infeasible", reason="No option"), '«fail!"No option"»')
        for key in ("command", "a+b", "b+cmd", "cmd+s»«click!1,1", "cmd+cmd+s", "cmd+"):
            with self.assertRaises(ValueError):
                send("press_key", key=key)
        for xy in ([64, 0], [0, 32], [False, 1], [1, 2.0], [-1, 1], [1]):
            with self.assertRaises(ValueError):
                send("left_click", coordinate=xy)
        for steps in (0, 16, -16, False, 2.5):
            with self.assertRaises(ValueError):
                send("scroll", coordinate=[3, 4], steps=steps)

    def test_one_call_and_literal_text(self):
        text = 'A & B < C "»«key!enter»'
        name, args, _ = policy.parse(TYPE.replace("San Francisco", text))
        self.assertEqual(args["text"], text)
        self.assertEqual(policy.command(name, args, (64, 32)), "«type!" + json.dumps(text, ensure_ascii=False) + "»")
        for raw in (SHOT + CLICK, TYPE + TYPE, TYPE.replace('name="text"', 'name="key"'), CLICK[:-1], "«key!enter»", ""):
            with self.assertRaises(ValueError):
                policy.parse(raw)
        self.assertEqual(policy.parse("All set."), ("done", {"message": "All set."}, None))
        self.assertEqual(policy.stamp(999.99), "Observed 0.99 s after your last mouse or keyboard action.")
        self.assertEqual(policy.stamp(1000), "Observed 1.00 s after your last mouse or keyboard action.")
