from app.meaning import (
    MAX_FINDINGS,
    MAX_QUOTED_WORDS,
    Support,
    WebSource,
    liner_notes,
    reply_lines,
    shorten_quotes,
)


def source(name):
    return WebSource(title=name, domain=name + ".example", url="https://" + name + ".example/")


def byte_span(text, sentence, chunks, part=0):
    start = text.encode().index(sentence.encode())
    return Support(part=part, start=start, end=start + len(sentence.encode()), chunks=chunks)


def test_supports_are_matched_to_lines_by_utf8_bytes():
    # Forty two-byte characters put every later byte offset forty past its character offset.
    text = "SONG: Café | Artist\nSUMMARY: " + "é" * 40 + "\nARTIST: First.\nOTHER: Second.\n"
    notes = liner_notes([(0, text)], [source("a")], [byte_span(text, "Second.", (0,))])
    assert notes["findings"] == [{"kind": "other", "text": "Second.", "sources": [1]}]
    assert notes["unsourced"] == 1


def test_a_support_applies_only_to_its_own_part():
    first = "SONG: Song | Artist\nARTIST: In part zero.\n"
    second = "OTHER: In part one.\n"
    support = byte_span(second, "In part one.", (0,), part=1)
    notes = liner_notes([(0, first), (1, second)], [source("a")], [support])
    assert [finding["text"] for finding in notes["findings"]] == ["In part one."]
    assert notes["unsourced"] == 1


def test_reply_lines_keep_known_tags_and_their_byte_offsets():
    text = "Intro line\nSONG: Café | Artist\nNOTE: not a tag\n  ARTIST : Spaced.\n"
    lines = reply_lines([(0, text)])
    assert [(line.tag, line.text) for line in lines] == [
        ("SONG", "Café | Artist"),
        ("ARTIST", "Spaced."),
    ]
    song, artist = lines
    assert text.encode()[song.start : song.end] == "SONG: Café | Artist".encode()
    assert text.encode()[song.text_start : song.end] == "Café | Artist".encode()
    assert text.encode()[artist.start : artist.text_start] == b"  ARTIST : "


def test_tags_match_in_uppercase_only():
    # A reply that restates the prompt's input, or writes a tag in another case, adds nothing.
    text = "Song title: Song\nPerformer: Artist\nArtist: Artist\nsong: Song | Artist\n"
    assert reply_lines([(0, text)]) == []


def test_markdown_and_list_markers_around_tags_are_ignored():
    text = (
        "**SONG:** Song | Artist\n"
        "## SUMMARY: What it means.\n"
        "- **ARTIST**: Bulleted and bold.\n"
        "1. ANNOTATION: Numbered.\n"
        "* OTHER: Starred bullet.**\n"
    )
    supports = [
        byte_span(text, "Bulleted and bold.", (0,)),
        byte_span(text, "Numbered.", (0,)),
        byte_span(text, "Starred bullet.", (0,)),
    ]
    notes = liner_notes([(0, text)], [source("a")], supports)
    assert notes["song"] == {"title": "Song", "artist": "Artist"}
    assert notes["summary"] == "What it means."
    assert [(finding["kind"], finding["text"]) for finding in notes["findings"]] == [
        ("artist", "Bulleted and bold."),
        ("annotation", "Numbered."),
        ("other", "Starred bullet."),
    ]


def test_a_support_that_runs_into_the_next_line_backs_only_the_line_it_starts_on():
    # With no full stop after the artist's point, Vertex's sentence runs on into the next line.
    text = "SONG: Song | Artist\nARTIST: The artist said so\nOTHER: A critic's view.\n"
    start = text.encode().index(b"The artist")
    support = Support(part=0, start=start, end=len(text.encode()) - 1, chunks=(0,))
    notes = liner_notes([(0, text)], [source("a")], [support])
    assert notes["findings"] == [{"kind": "artist", "text": "The artist said so", "sources": [1]}]
    assert notes["unsourced"] == 1


def test_a_support_from_the_start_of_a_line_backs_it_only_if_it_reaches_the_text():
    text = "SONG: Song | Artist\nARTIST: One.\nOTHER: Two.\n"
    one = text.encode().index(b"ARTIST")
    two = text.encode().index(b"OTHER")
    supports = [
        # The whole line, tag included, as a sentence segment that starts at the tag gives it.
        Support(part=0, start=one, end=text.encode().index(b"\nOTHER"), chunks=(0,)),
        # Only the tag.
        Support(part=0, start=two, end=two + len(b"OTHER:"), chunks=(0,)),
    ]
    notes = liner_notes([(0, text)], [source("a")], supports)
    assert [finding["text"] for finding in notes["findings"]] == ["One."]
    assert notes["unsourced"] == 1


def test_the_first_song_line_with_a_title_is_the_song():
    text = "SONG:\nSONG: | Artist\nSONG: Song | Artist\nARTIST: One.\n"
    notes = liner_notes([(0, text)], [source("a")], [byte_span(text, "One.", (0,))])
    assert notes["song"] == {"title": "Song", "artist": "Artist"}
    assert len(notes["findings"]) == 1


def test_findings_are_shown_by_kind_and_sources_numbered_in_that_order():
    text = (
        "SONG: Song | Artist\n"
        "OTHER: A critic's view.\n"
        "ANNOTATION: A lyric site's view.\n"
        "ARTIST: The artist's view.\n"
    )
    supports = [
        byte_span(text, "A critic's view.", (2,)),
        byte_span(text, "A lyric site's view.", (1, 2)),
        byte_span(text, "The artist's view.", (0,)),
    ]
    notes = liner_notes([(0, text)], [source("a"), source("b"), source("c")], supports)
    assert [(finding["kind"], finding["sources"]) for finding in notes["findings"]] == [
        ("artist", [1]),
        ("annotation", [2, 3]),
        ("other", [3]),
    ]
    assert [item["title"] for item in notes["sources"]] == ["a", "b", "c"]


def test_at_most_max_findings_are_kept_and_the_rest_counted():
    text = "SONG: Song | Artist\n" + "".join(f"OTHER: Point {n}.\n" for n in range(12))
    supports = [byte_span(text, f"Point {n}.", (0,)) for n in range(12)]
    notes = liner_notes([(0, text)], [source("a")], supports)
    assert len(notes["findings"]) == MAX_FINDINGS
    assert notes["findings"][0]["text"] == "Point 0."
    assert notes["unsourced"] == 0
    assert notes["overflow"] == 12 - MAX_FINDINGS


def test_the_artists_words_are_kept_first_when_findings_are_capped():
    others = "".join(f"OTHER: Point {n}.\n" for n in range(MAX_FINDINGS))
    text = "SONG: Song | Artist\n" + others + "ARTIST: First word.\nARTIST: Second word.\n"
    sentences = [f"Point {n}." for n in range(MAX_FINDINGS)] + ["First word.", "Second word."]
    supports = [byte_span(text, sentence, (0,)) for sentence in sentences]
    notes = liner_notes([(0, text)], [source("a")], supports)
    texts = [finding["text"] for finding in notes["findings"]]
    assert texts[:2] == ["First word.", "Second word."]
    assert texts[2:] == [f"Point {n}." for n in range(MAX_FINDINGS - 2)]
    assert notes["overflow"] == 2


def test_chunks_that_arent_usable_sources_dont_count():
    text = "SONG: Song | Artist\nARTIST: One.\nOTHER: Two.\n"
    supports = [byte_span(text, "One.", (0, 5)), byte_span(text, "Two.", (7,))]
    notes = liner_notes([(0, text)], [None, source("a")], supports)
    assert notes["findings"] == []
    assert notes["unsourced"] == 2
    assert notes["summary"] is None


def test_the_summary_is_kept_only_with_a_sourced_finding():
    text = "SONG: Song | Artist\nSUMMARY: What it means.\nARTIST: One.\n"
    sourced = liner_notes([(0, text)], [source("a")], [byte_span(text, "One.", (0,))])
    unsourced = liner_notes([(0, text)], [source("a")], [])
    assert sourced["summary"] == "What it means."
    assert unsourced["summary"] is None


def test_only_long_quotes_are_shortened():
    long_words = " ".join(f"w{n}" for n in range(20))
    assert shorten_quotes(f'He sang "{long_words}".') == (
        'He sang "w0 w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11…".'
    )
    twelve = " ".join(f"w{n}" for n in range(12))
    assert shorten_quotes(f"“{twelve}”") == f"“{twelve}”"
    assert shorten_quotes("No quotes here.") == "No quotes here."


def test_long_single_quoted_passages_are_shortened():
    long_words = " ".join(f"w{n}" for n in range(14))
    assert shorten_quotes(f"He opens with '{long_words}' here.") == (
        "He opens with 'w0 w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11…' here."
    )
    assert shorten_quotes(f"He opens with ‘{long_words}’.") == (
        "He opens with ‘w0 w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11…’."
    )


def test_apostrophes_arent_quote_marks():
    # A curly apostrophe inside a curly single quote doesn't close it.
    inside = "don’t " + " ".join(f"w{n}" for n in range(13))
    assert shorten_quotes(f"It opens ‘{inside}’.") == (
        "It opens ‘don’t w0 w1 w2 w3 w4 w5 w6 w7 w8 w9 w10…’."
    )
    text = "Young's song is about Pegi, and he was sleepin' on it, the critic’s notes say."
    assert shorten_quotes(text) == text


def test_short_quotes_stop_once_they_add_up_to_the_total():
    quotes = [" ".join(f"q{n}w{m}" for m in range(8)) for n in range(4)]
    text = " ".join(f'"{quote}"' for quote in quotes)
    shortened = shorten_quotes(text)
    assert shortened == (f'"{quotes[0]}" "{quotes[1]}" "q2w0 q2w1 q2w2 q2w3…" "…"')
    quoted_words = [word for word in shortened.split() if word.strip('"…')]
    assert len(quoted_words) == MAX_QUOTED_WORDS


def test_the_summarys_quotes_are_capped_on_their_own():
    quotes = " ".join(f"'{' '.join(f'w{n}' for n in range(10))}'" for _ in range(3))
    text = f"SONG: Song | Artist\nSUMMARY: It repeats {quotes}.\nARTIST: One.\n"
    notes = liner_notes([(0, text)], [source("a")], [byte_span(text, "One.", (0,))])
    ten = " ".join(f"w{n}" for n in range(10))
    assert notes["summary"] == f"It repeats '{ten}' '{ten}' '…'."
