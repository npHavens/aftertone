import pytest

from app.matching import recording_match


@pytest.mark.parametrize(
    ("proposal", "track"),
    [
        # Same song, written the same way.
        (("The Beatles", "Hey Jude"), ("The Beatles", "Hey Jude")),
        # Case and spacing don't matter.
        (("  the beatles ", "HEY   JUDE"), ("The Beatles", "Hey Jude")),
        # Accents don't matter.
        (("Beyonce", "Halo"), ("Beyoncé", "Halo")),
        (("Sigur Ros", "Hoppipolla"), ("Sigur Rós", "Hoppípolla")),
        # Punctuation doesn't matter.
        (("Queen", "Dont Stop Me Now"), ("Queen", "Don't Stop Me Now")),
        (
            ("The Beatles", "Sgt Peppers Lonely Hearts Club Band"),
            ("The Beatles", "Sgt. Pepper's Lonely Hearts Club Band"),
        ),
        # "&" and "and" are the same.
        (("Simon and Garfunkel", "The Boxer"), ("Simon & Garfunkel", "The Boxer")),
        # A version suffix on the catalog title doesn't matter.
        (
            ("The Beatles", "Here Comes the Sun"),
            ("The Beatles", "Here Comes the Sun - Remastered 2009"),
        ),
        (("The Beatles", "Hey Jude"), ("The Beatles", "Hey Jude (Remastered 2015)")),
        (("Fleetwood Mac", "Dreams"), ("Fleetwood Mac", "Dreams [2004 Remaster]")),
        # Other release notes don't matter either.
        (("Queen", "Bohemian Rhapsody"), ("Queen", "Bohemian Rhapsody - Remastered 2011")),
        (("Oasis", "Wonderwall"), ("Oasis", "Wonderwall - 2014 Remastered Version")),
        (("Prince", "Kiss"), ("Prince", "Kiss - Single Version")),
        (("Toto", "Africa"), ("Toto", "Africa - Radio Edit")),
        # Featured artists in the catalog title don't matter.
        (
            ("Lil Nas X", "Old Town Road"),
            ("Lil Nas X, Billy Ray Cyrus", "Old Town Road (feat. Billy Ray Cyrus)"),
        ),
        (("Marshmello", "Happier"), ("Marshmello, Bastille", "Happier (with Bastille)")),
        # The proposed artist only has to be one of the track's artists.
        (("Billy Ray Cyrus", "Old Town Road"), ("Lil Nas X, Billy Ray Cyrus", "Old Town Road")),
        # A featured artist in the proposal doesn't matter either.
        (
            ("Lil Nas X feat. Billy Ray Cyrus", "Old Town Road"),
            ("Lil Nas X, Billy Ray Cyrus", "Old Town Road"),
        ),
        (
            ("Daft Punk ft. Pharrell Williams", "Get Lucky"),
            ("Daft Punk, Pharrell Williams", "Get Lucky"),
        ),
        # Apple Music credits collaborations with "&" and "feat.".
        (("Lil Nas X", "Old Town Road"), ("Lil Nas X & Billy Ray Cyrus", "Old Town Road")),
        (("Daft Punk", "Get Lucky"), ("Daft Punk feat. Pharrell Williams", "Get Lucky")),
        # Several release notes, each after its own " - ".
        (("The Beatles", "Hey Jude"), ("The Beatles", "Hey Jude - Mono - 2015 Remaster")),
        # A version note on the proposed title doesn't matter either.
        (("The Beatles", "Hey Jude (Remastered)"), ("The Beatles", "Hey Jude")),
        # Brackets at the start of a title are part of it.
        (
            ("The Rolling Stones", "(I Can't Get No) Satisfaction"),
            ("The Rolling Stones", "(I Can't Get No) Satisfaction - Mono Version"),
        ),
    ],
)
def test_the_same_song_matches(proposal, track):
    assert recording_match(*proposal, *track) == "same"


@pytest.mark.parametrize(
    ("proposal", "track"),
    [
        (("Toto", "Africa"), ("Toto", "Africa - Live")),
        (("Toto", "Africa"), ("Toto", "Africa (Live at Wembley)")),
        (("Toto", "Africa"), ("Toto", "Africa - Live 1991")),
        (("Toto", "Africa"), ("Toto", "Africa - Live in Tokyo, 1980")),
        (("Toto", "Africa"), ("Toto", "Africa (Live Version)")),
        (("Toto", "Africa"), ("Toto", "Africa - Live, 1985")),
        (("Toto", "Africa"), ("Toto", "Africa - Live with the London Symphony Orchestra")),
        (("Toto", "Africa"), ("Toto", "Africa - Live / 2011 Remaster")),
        (("Toto", "Africa"), ("Toto", "Africa - Live - 2009 Remaster")),
        # Release notes around the Live note don't matter.
        (("Toto", "Africa"), ("Toto", "Africa (Live) - 2009 Remaster")),
        (("Toto", "Africa (Remastered)"), ("Toto", "Africa - Live")),
    ],
)
def test_a_live_recording_of_the_song_is_a_live_match(proposal, track):
    assert recording_match(*proposal, *track) == "live"


@pytest.mark.parametrize(
    ("proposal", "track"),
    [
        (("Toto", "Africa - Live"), ("Toto", "Africa - Live")),
        # A proposal that doesn't say which performance takes any.
        (("Toto", "Africa (Live)"), ("Toto", "Africa - Live at Wembley")),
        (("Toto", "Africa (Live Version)"), ("Toto", "Africa - Live in Tokyo")),
        # A proposal for one performance matches it.
        (("Toto", "Africa (Live at Wembley)"), ("Toto", "Africa - Live at Wembley")),
    ],
)
def test_a_proposed_live_recording_matches_a_live_track(proposal, track):
    assert recording_match(*proposal, *track) == "same"


def test_another_performance_is_only_a_live_match_for_a_proposed_one():
    assert recording_match(
        "Toto", "Africa (Live at Wembley)", "Toto", "Africa - Live in Tokyo"
    ) == ("live")


def test_a_proposed_live_recording_doesnt_match_the_studio_one():
    assert recording_match("Toto", "Africa - Live", "Toto", "Africa") is None


def test_a_title_that_starts_with_live_is_not_a_live_note():
    assert recording_match("Oasis", "Live Forever", "Oasis", "Live Forever") == "same"
    assert recording_match("Oasis", "Forever", "Oasis", "Live Forever") is None


@pytest.mark.parametrize(
    ("proposal", "track"),
    [
        # A different song by the same artist.
        (("The Beatles", "Yesterday"), ("The Beatles", "Let It Be")),
        # The same title by a different artist, such as a cover.
        (("The Beatles", "Yesterday"), ("Boyz II Men", "Yesterday")),
        (("Leonard Cohen", "Hallelujah"), ("Karaoke Hits Band", "Hallelujah")),
        # A title that only starts or ends the same way.
        (("The Beatles", "Hey"), ("The Beatles", "Hey Jude")),
        (("Prince", "Rain"), ("Prince", "Purple Rain")),
        # An artist whose name only contains the proposed one.
        (("Queen", "Under Pressure"), ("Queensryche", "Under Pressure")),
        # Part of a group's name, which only a catalog credit is split into.
        (("Earth, Wind & Fire", "September"), ("Fire", "September")),
        # A different recording of the song, marked in the title. Live is matched as "live".
        (("Toto", "Africa"), ("Toto", "Africa - Demo")),
        (("Toto", "Africa"), ("Toto", "Africa (Live Demo)")),
        (("Toto", "Africa"), ("Toto", "Africa - Live Acoustic")),
        (("Toto", "Africa"), ("Toto", "Africa (Live 1982 Acoustic)")),
        (("Toto", "Africa"), ("Toto", "Africa - Live at Wembley - Demo")),
        (("Toto", "Africa"), ("Toto", "Africa - Live in Tokyo - Instrumental")),
        (("Toto", "Africa"), ("Toto", "Africa (Live Unplugged)")),
        (("Toto", "Africa"), ("Toto", "Africa (Instrumental)")),
        (("Toto", "Africa"), ("Toto", "Africa - Acoustic")),
        (("Toto", "Africa"), ("Toto", "Africa (Karaoke Version)")),
        (("Lil Nas X", "Old Town Road"), ("Lil Nas X, Billy Ray Cyrus", "Old Town Road - Remix")),
        # Another artist's live recording is a cover.
        (("Toto", "Africa"), ("Karaoke Hits Band", "Africa - Live")),
        # A different part of a multi-part piece.
        (
            ("Pink Floyd", "Shine On You Crazy Diamond (Parts I-V)"),
            ("Pink Floyd", "Shine On You Crazy Diamond (Parts VI-IX)"),
        ),
        # Only part of a two-name credit that isn't split into artists.
        (("Simon", "The Boxer"), ("Simon and Garfunkel", "The Boxer")),
        # A title that differs from the proposal beyond a version note.
        (
            ("The Rolling Stones", "Satisfaction"),
            ("The Rolling Stones", "(I Can't Get No) Satisfaction"),
        ),
        # A proposal with nothing left to compare matches nothing.
        (("", ""), ("The Beatles", "Hey Jude")),
        (("The Beatles", "   "), ("The Beatles", "Hey Jude")),
    ],
)
def test_a_different_song_does_not_match(proposal, track):
    assert recording_match(*proposal, *track) is None
