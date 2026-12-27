import pytest

from app.matching import track_matches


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
        # Featured artists in the catalog title don't matter.
        (
            ("Lil Nas X", "Old Town Road"),
            ("Lil Nas X, Billy Ray Cyrus", "Old Town Road (feat. Billy Ray Cyrus) - Remix"),
        ),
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
    assert track_matches(*proposal, *track) is True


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
    assert track_matches(*proposal, *track) is False
