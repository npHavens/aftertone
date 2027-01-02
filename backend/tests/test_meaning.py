from app.meaning import (
    MAX_FINDINGS,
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
    text = "Intro line\nsong: Café | Artist\nNOTE: not a tag\n  ARTIST : Spaced.\n"
    lines = reply_lines([(0, text)])
    assert [(line.tag, line.text) for line in lines] == [
        ("SONG", "Café | Artist"),
        ("ARTIST", "Spaced."),
    ]
    assert text.encode()[lines[0].start : lines[0].end] == "song: Café | Artist".encode()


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


def test_at_most_max_findings_are_kept():
    text = "SONG: Song | Artist\n" + "".join(f"OTHER: Point {n}.\n" for n in range(12))
    supports = [byte_span(text, f"Point {n}.", (0,)) for n in range(12)]
    notes = liner_notes([(0, text)], [source("a")], supports)
    assert len(notes["findings"]) == MAX_FINDINGS
    assert notes["findings"][0]["text"] == "Point 0."
    assert notes["unsourced"] == 0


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
