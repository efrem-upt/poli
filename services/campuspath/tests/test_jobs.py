import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from campuspath.jobs import QUEUE_LIMIT, Videos, queue_limit
from campuspath.routing import Tour
from campuspath.text import say


class RenderQueueTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tour = Tour()
        example = cls.tour.example()["steps"]
        # Walks of different lengths are different videos.
        cls.routes = [cls.tour.route(example[0]["index"], step["index"], "ro") for step in example[1:5]]

    def test_a_full_queue_answers_busy_and_takes_requests_again_once_it_moves(self):
        release = threading.Event()

        def render(tour, route, output, progress=None, poster=None):
            release.wait(10)
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_bytes(b"video")

        with tempfile.TemporaryDirectory() as cache, \
                mock.patch("campuspath.jobs.CACHE", Path(cache)), \
                mock.patch("campuspath.jobs.render", render), \
                mock.patch.dict(os.environ, {"CAMPUSPATH_RENDER_QUEUE": "2"}):
            videos = Videos(self.tour)
            try:
                first, second, third, fourth = self.routes
                accepted = [videos.request(first), videos.request(second)]
                self.assertTrue(all(video["state"] in ("queued", "rendering") for video in accepted))
                refused = videos.request(third)
                self.assertEqual((refused["state"], refused["message"]), ("error", say("ro", "render.busy")))
                self.assertNotIn(refused["key"], videos.jobs)
                # A walkthrough already waiting is shared, not refused.
                self.assertIn(videos.request(first)["state"], ("queued", "rendering"))
                release.set()
                videos.workers.submit(lambda: None).result(10)
                self.assertIn(videos.request(fourth)["state"], ("queued", "rendering", "ready"))
            finally:
                release.set()
                videos.workers.shutdown()

    def test_the_limit_comes_from_the_environment_when_it_is_a_positive_number(self):
        self.assertEqual(queue_limit(" 5 "), 5)
        for value in (None, "", "0", "-3", "many", "2.5"):
            with self.subTest(value=value):
                self.assertEqual(queue_limit(value), QUEUE_LIMIT)


if __name__ == "__main__":
    unittest.main()
