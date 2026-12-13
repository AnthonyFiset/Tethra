use super::*;

fn cleaned(text: &str) -> String {
    String::from_utf8(clean(text.as_bytes())).expect("text")
}

#[test]
fn only_text_and_colours_come_out_of_the_history() {
    let hostile = concat!(
        "a\u{9d}133;A;v=2;sh=zsh\u{9c}b\n",
        "c\u{9b}?2004hd\n",
        "\x1b]133;C\x07e\x1b]52;c;SGk=\x1b\\f\n",
        "\x1b]8;;https://example.com/\x1b\\link\x1b]8;;\x1b\\\n",
        "\x1b[?1049h\x1b[2J\x1b[5;5Hg\x1bc\x07\x08\x7fh\n",
        "\x1bP1$r0m\x1b\\i\x1b(0j\r\n",
    );
    let plain = cleaned(hostile);
    assert_eq!(
        plain,
        "a133;A;v=2;sh=zshb\r\nc?2004hd\r\nef\r\nlink\r\ngh\r\nij\r\n"
    );
    let kept = "Grüße, 日本\u{a0}語 🎉 e\u{301}\tx\n";
    assert_eq!(cleaned(kept), kept.replace('\n', "\r\n"));
}

#[test]
fn colours_are_whole_on_each_line_and_end_with_it() {
    let text = "\x1b[1m\x1b[38;5;12mone\ntwo\x1b[48;2;1;2;3m \x1b[22m\x1b[39mx\x1b[49my\n\x1b[0;4:3;58:2::9:9:9mz\x1b[24m\x1b[mw\n\nend";
    assert_eq!(
        cleaned(text),
        concat!(
            "\x1b[0;1;38;5;12mone\x1b[0m\r\n",
            "\x1b[0;1;38;5;12mtwo\x1b[0;1;38;5;12;48;2;1;2;3m \x1b[0;48;2;1;2;3mx\x1b[0my\r\n",
            "\x1b[0;4:3;58:2::9:9:9mz\x1b[0mw\r\n",
            "\r\n",
            "end\r\n"
        )
    );
    // A colour for every character does not pile up.
    let many: String = (0..4000)
        .map(|n| format!("\x1b[38;2;{};0;0mx", n % 256))
        .collect();
    assert!(cleaned(&many).len() < many.len() + 4000 * 2 + 10);
}

#[test]
fn line_drawing_is_text() {
    assert_eq!(cleaned("\x0elqk\x0f lqk\n"), "┌─┐ lqk\r\n");
}

const SCREEN: [&str; 3] = ["8", "9", "$"];

fn drawing() -> Vec<u8> {
    b"\x1b[?25l\x1b[H8\x1b[K\r\n9\x1b[K\r\n$\x1b[K\x1b[?25h\x1b[C".to_vec()
}

fn kept(rows: usize) -> Kept {
    Kept {
        rows,
        lines: (0..rows)
            .flat_map(|n| format!("h{n}\r\n").into_bytes())
            .collect(),
        screen: SCREEN.map(str::to_owned).to_vec(),
    }
}

/// tmux's answer for `kept`.
fn answer(lines: &str, history: usize) -> Vec<u8> {
    format!(
        "motd\ntethra-kept|{history}|3\n{}\ntethra-kept|screen\n{lines}tethra-kept|end\n",
        SCREEN.join("\n")
    )
    .into_bytes()
}

#[test]
fn an_answer_is_read_whole_or_not_at_all() {
    let whole = answer("h0\nh1\n", 2);
    assert_eq!(parse(&whole, 5000), Some(kept(2)));
    for end in 0..whole.len() {
        assert_eq!(parse(&whole[..end], 5000), None, "cut at {end}");
    }
    // A line may look like the end of the answer.
    // A start-up file that prints something need not end the line.
    let open = [b"hello, ".as_slice(), &whole[b"motd\n".len()..]].concat();
    assert_eq!(parse(&open, 5000), Some(kept(2)));
    let tricky = parse(&answer("tethra-kept|end\nh1\n", 2), 5000).expect("an answer");
    assert_eq!(tricky.lines, b"tethra-kept|end\r\nh1\r\n");
    // Without a history tmux gives the first row of the screen.
    let none = parse(&answer("8\n", 0), 5000).expect("an answer");
    assert_eq!((none.rows, none.lines.len()), (0, 0));
}

async fn woven(output: &[&[u8]], kept: Option<Kept>) -> String {
    let (sender, receiver) = mpsc::channel(64);
    for piece in output {
        sender.send(Bytes::copy_from_slice(piece)).await.unwrap();
    }
    let history = KeptHistory(tokio::spawn(async move { kept }));
    let mut all = history.put_into(PtySize::new(80, 3), receiver).await;
    sender.send(Bytes::from_static(b"later")).await.unwrap();
    drop(sender);
    let mut text = Vec::new();
    while let Some(data) = all.recv().await {
        text.extend_from_slice(&data);
    }
    String::from_utf8(text).expect("text")
}

#[tokio::test]
async fn the_history_goes_before_the_drawing_of_the_same_moment() {
    let begin = b"\x1b[?1h\x1b[H\x1b[2J\x1b[1;3r".as_slice();
    let block = "\x1b7\x1b(B\x1b[0m\x1b[r\x1b[H";
    let lines = "h0\r\nh1\r\n\n\n\x1b[1;3r\x1b8";
    let drawn = String::from_utf8(drawing()).unwrap();

    let idle = woven(&[begin, &drawing()], Some(kept(2))).await;
    let start = String::from_utf8(begin.to_vec()).unwrap();
    assert_eq!(idle, format!("{start}{block}{lines}{drawn}later"));

    // Two lines have gone by since the first drawing, and are in the history.
    let older = b"\x1b[?25l\x1b[H6\r\n7\r\n8\x1b[?25h\n9\n$".as_slice();
    let older_text = String::from_utf8(older.to_vec()).unwrap();
    let busy = woven(&[begin, older, &drawing()], Some(kept(2))).await;
    let clears = "\x1b[2J\x1b[3J";
    assert_eq!(
        busy,
        format!("{start}{older_text}{block}{clears}{lines}{drawn}later")
    );

    // No drawing looks like the answer: before the first one, and nothing is lost.
    let strange = woven(&[begin, older], Some(kept(2))).await;
    assert_eq!(strange, format!("{start}{block}{lines}{older_text}later"));
}

#[tokio::test]
async fn without_a_history_the_output_is_as_it_came() {
    let output = [b"\x1b[H\x1b[2J".as_slice(), &drawing()];
    let plain = String::from_utf8(output.concat()).unwrap() + "later";
    assert_eq!(woven(&output, None).await, plain);
    assert_eq!(woven(&output, Some(kept(0))).await, plain);
}

#[test]
fn rows_are_read_however_tmux_gets_from_one_to_the_next() {
    let output = "\x1b[?25l\x1b[Ha\x1b[3Cb\x1b[K\r\n\x1b[3;4Hc\x1b(0q\x1b(B\x1b[K\x1b[1;1Hlater";
    let (rows, whole) = drawn_rows(output.as_bytes(), 3);
    assert!(whole);
    assert_eq!(rows, ["a   b", "", "   c─"]);
    assert!(!drawn_rows(b"\x1b[Ha\r\nb", 3).1);
}

/// What a terminal of `cols` by `rows` has shown after `output`: the rows that
/// have gone up and the ones on the screen.
fn shown(output: &[u8], cols: usize, rows: usize) -> (Vec<String>, Vec<String>) {
    let (mut gone, mut screen) = (Vec::new(), vec![String::new(); rows]);
    let (mut row, mut kept) = (0, 0);
    let mut chars = std::str::from_utf8(output).expect("text").chars();
    while let Some(c) = chars.next() {
        let mut down = false;
        match c {
            '\x1b' => match chars.next() {
                Some('7') => kept = row,
                Some('8') => row = kept,
                Some('(') => drop(chars.next()),
                _ => {
                    let mut text = String::new();
                    let last = chars.by_ref().find(|c| {
                        let is_last = c.is_ascii_alphabetic();
                        if !is_last {
                            text.push(*c);
                        }
                        is_last
                    });
                    if last == Some('H') {
                        let to = text.split(';').next().unwrap_or_default();
                        row = to.parse().unwrap_or(1) - 1;
                    }
                }
            },
            '\r' => {}
            '\n' => down = true,
            c => {
                if screen[row].len() == cols {
                    down = true;
                }
                if down && row + 1 < rows {
                    row += 1;
                } else if down {
                    gone.push(screen.remove(0));
                    screen.push(String::new());
                }
                down = false;
                screen[row].push(c);
            }
        }
        if down && row + 1 < rows {
            row += 1;
        } else if down {
            gone.push(screen.remove(0));
            screen.push(String::new());
        }
    }
    (gone, screen)
}

/// tmux counts the rows at the width of its window. Where another client decides
/// that width, a line can take more rows here, or fewer.
#[test]
fn all_of_the_history_is_above_the_screen_whatever_the_width() {
    let lines = b"aaaaaaaaaaaa\r\nb\r\n".as_slice();
    for (counted, cols, rows) in [
        (2, 12, ["aaaaaaaaaaaa", "b"].as_slice()),
        (2, 5, &["aaaaa", "aaaaa", "aa", "b"]),
        (4, 12, &["aaaaaaaaaaaa", "b"]),
    ] {
        for height in [1, 2, 3, 6, 10] {
            let kept = Kept {
                rows: counted,
                lines: lines.to_vec(),
                screen: Vec::new(),
            };
            let (gone, screen) = shown(&kept.as_output(height, b""), cols, height);
            if height > 1 {
                assert_eq!(gone, rows, "{counted} rows, {cols} x {height}");
            }
            assert!(
                screen.iter().all(String::is_empty) || height == 1,
                "{screen:?}"
            );
        }
    }
}

/// A host that is slow to answer while a program draws all the time.
#[test]
fn the_place_is_found_at_once_in_much_output() {
    let one = [
        b"\x1b[H".as_slice(),
        &b"other text \x1b[K\r\n".repeat(40),
        b"$",
    ]
    .concat();
    let much = one.repeat((4 << 20) / one.len());
    let screen: Vec<String> = (0..40).map(|row| format!("row {row}")).collect();
    let began = std::time::Instant::now();
    assert_eq!(last_drawing(&much, &screen), None);
    let took = began.elapsed();
    assert!(
        took < Duration::from_secs(2),
        "{} bytes took {took:?}",
        much.len()
    );
}

/// What tmux 3.7b has printed for [`kept_rows_script`], with other text in it.
fn kept_rows(facts: &str, lines: &str) -> Vec<u8> {
    format!("a word of a start-up file\n{ANSWER}{facts}\n{lines}{ANSWER_END}\n").into_bytes()
}

#[test]
fn the_newest_rows_come_with_the_screen_and_what_is_known_of_them() {
    let lines = "one\n\x1b[31mtwo\x1b[39m\n\n$ \n\n";
    let rows = parse_kept_rows(&kept_rows("3|100000|2|80|0", lines), 1000);
    assert_eq!(
        rows,
        Some(KeptRows {
            cols: 80,
            rows: 2,
            above: 3,
            history: 3,
            whole: true,
            full_screen: false,
            text: "one\r\n\x1b[0;31mtwo\x1b[0m\r\n\r\n$ \r\n".to_owned(),
        })
    );
    let facts = |facts: &str, asked| {
        let kept = parse_kept_rows(&kept_rows(facts, lines), asked).expect("rows");
        (kept.above, kept.whole, kept.full_screen)
    };
    // There are more than were asked for, or tmux has dropped some.
    assert_eq!(facts("5000|100000|2|80|0", 1000), (1000, false, false));
    assert_eq!(facts("1900|2000|2|80|0", 5000), (1900, false, false));
    assert_eq!(facts("3|100000|2|80|1", 1000), (3, true, true));
}

#[test]
fn an_answer_that_is_cut_short_or_is_none_says_nothing() {
    for answer in [
        &b""[..],
        b"no server running\n",
        &kept_rows("3|100000|2|80", "one\n"),
        &kept_rows("x|100000|2|80|0", "one\n"),
        format!("{ANSWER}3|100000|2|80|0\none\ntwo\n").as_bytes(),
    ] {
        assert_eq!(parse_kept_rows(answer, 1000), None);
    }
    // The end is looked for at the end: a program can print the same.
    let sly = kept_rows("1|100000|1|80|0", &format!("one\n{ANSWER_END}\ntwo\n"));
    let kept = parse_kept_rows(&sly, 1000).expect("rows");
    assert!(kept.text.ends_with("\r\ntwo"), "{:?}", kept.text);
}

#[test]
fn controls_of_a_host_do_not_come_with_its_rows() {
    let lines =
        "a\x1b]52;c;SGk=\x07b\x1b[2J\x1b[?1049hc\x1b]8;;https://example.com/\x1b\\d\x1bce\n";
    let kept = parse_kept_rows(&kept_rows("0|100000|1|80|0", lines), 10).expect("rows");
    assert_eq!(kept.text, "abcde");
}
