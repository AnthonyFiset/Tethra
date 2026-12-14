// The parts of a command line. Under each line stands what its characters are.

import assert from "node:assert/strict";
import { test } from "node:test";
import { tokenize, type Token, type TokenKind } from "../highlight";

const SIGNS: Readonly<Record<TokenKind, string>> = {
  text: ".",
  command: "C",
  option: "o",
  string: "s",
  path: "p",
  variable: "v",
  operator: "=",
  comment: "#",
  error: "!",
};

const picture = (tokens: readonly Token[]) =>
  tokens.map(({ start, end, kind }) => SIGNS[kind].repeat(end - start)).join("");

const LINES = `
  git commit -m "x" | tee $LOG
  CCC........oo.sss.=.CCC.vvvv
  FOO=bar BAZ=~/x make -j8 all >out.txt 2>&1 && echo done
  vvv=....vvv=ppp.CCCC.ooo.....=........====.==.CCCC.....
  sudo -u root -E ls -la /etc ./a ../b ~ . ..
  CCCC.oo......oo.CC.ooo.pppp.ppp.pppp.p.p.pp
  env A=1 -u B python3 script.py --file=/etc/hosts --n=3 --x="y z" --p=$A/b
  CCC.v=..oo...CCCCCCC...........ooooooopppppppppp.oooo..oooosssss.oooovvpp
  for x in a b *.ts; do echo "$x" '$no'; done
  ===.v.==.........=.==.CCCC.svvs.sssss=.====
  if [[ -f a/b ]]; then ls; elif true; then :; fi
  ==.CC.oo.ppp...=.====.CC=.====.CCCC=.====.C=.==
  case $x in a) ls;; *) rm -rf "$d";; esac
  ====.vv.==..=.CC==.C=.CC.ooo.svvs==.====
  echo "a $(git log -1 'q') b \${HOME:-/x} c" \`date +%s\` $((1 + x * (2+3))) $?
  CCCC.sss==CCC.....oo.sss=sssvvvvvvvvvvvsss.=CCCC....=.===.............==.vv
  echo "unclosed $USER and
  CCCC.!!!!!!!!!!vvvvv!!!!
  echo 'unclosed
  CCCC.!!!!!!!!!
  echo "a $(echo 'b') c
  CCCC.!!!==CCCC.sss=!!
  echo $(ls -l
  CCCC.!!CC.oo
  echo \`ls -l "a\`
  CCCC.=CC.oo.!!=
  echo \${HOME
  CCCC.!!!!!!
  echo one \\
  CCCC.....!
  diff <(sort a) >(cat) 2>(x) >>(y)
  CCCC.==CCCC..=.==CCC=..==C=..==C=
  cat <<EOF >/tmp/x; tar czf - . | ssh host 'cat > x'
  CCC.==....=pppppp=.CCC.......p.=.CCC......sssssssss
  foo() { echo hi; }; function bar { ls }
  CCC==.=.CCCC...=.==.========.vvv.=.CC..
  curl -H "A: b" https://example.com/a?b=c&d
  CCCC.oo.ssssss..........................=C
  ls | xargs -I {} -P 4 rm {} ; nohup ./run.sh & disown
  CC.=.CCCCC.oo....oo...CC....=.CCCCC.CCCCCCCC.=.CCCCCC
  a=(1 2 "3") b+=x c[2]=y cmd
  v==....sss=.v==..vvvv=..CCC
  echo #not a comment
  CCCC...............
  (cd /tmp && ls)
  =CC.pppp.==.CC=
  ! true; time sleep 1; { ls; }
  =.CCCC=.====.CCCCC..=.=.CC=.=
  ls *(.) **/*.ts 漢字 é
  CC......ppppppp.....
  >out cmd arg
  =....CCC....
  ls -la
  CC.ooo
  echo "say \\"hi\\" to $USER"
  CCCC.sssssssssssssssvvvvvs
  echo 'a "b" c'
  CCCC.sssssssss
  echo $'a\\'b' $"x"
  CCCC.sssssss.ssss
  echo a\\ b/c
  CCCC.pppppp
  ~/bin/run -v
  CCCCCCCCC.oo
  ./gradlew build
  CCCCCCCCC......
  "my cmd" arg
  ssssssss....
  $EDITOR file
  vvvvvvv.....
  if
  ==
  echo a&&b||c
  CCCC..==C==C
  make 2>/dev/null |& tee log
  CCCC.==ppppppppp.==.CCC....
  sleep 1 &> /dev/null
  CCCCC...==.ppppppppp
  cat <<< "$x"
  CCC.===.svvs
  echo $(( 3 )) end
  CCCC.===...==....
  echo $(cat $(ls))
  CCCC.==CCC.==CC==
  echo "$((1+2))"
  CCCC.s===...==s
  echo $x$y-z
  CCCC.vvvv..
  echo a$
  CCCC...
  A= cmd
  v=.CCC
  PATH=$HOME/bin:$PATH cmd
  vvvv=vvvvvpppppvvvvv.CCC
  command -v git
  CCCCCCC.oo.CCC
  nice -n 10 make
  CCCC.oo....CCCC
  for f; do rm $f; done
  ===.v=.==.CC.vv=.====
  tar -C/tmp x
  CCC.oooooo..
  scp a.txt user@host:/tmp/
  CCC.......ppppppppppppppp
  echo \${a[1]} \${b%.*} \${c:-"d e"}
  CCCC.vvvvvvv.vvvvvvv.vvvvvsssssv
  git log --format='%h %s' HEAD~1
  CCC.....ooooooooosssssss.......
  echo -- - -x
  CCCC.oo...oo
  )
  =
  |
  =
`;

test("each part of a command line is told for what it is", () => {
  const rows = LINES.split("\n").slice(1, -1).map((row) => row.slice(2));
  assert.ok(rows.length >= 100);
  for (let i = 0; i < rows.length; i += 2) {
    assert.deepEqual([rows[i], picture(tokenize(rows[i]))], [rows[i], rows[i + 1]]);
  }
});

test("a comment is one where the shell is known to have them", () => {
  const line = "ls # -la 'x' $(y)";
  assert.equal(picture(tokenize(line)), "CC...ooo.sss.==C=");
  assert.equal(picture(tokenize(line, { comments: true })), "CC.##############");
  assert.equal(picture(tokenize("ls a#b", { comments: true })), "CC....");
});

/** Every token begins where the one before it ends, and is of another kind. */
function covers(text: string): void {
  const tokens = tokenize(text);
  let at = 0;
  for (const [i, { start, end, kind }] of tokens.entries()) {
    assert.equal(start, at, JSON.stringify(text));
    assert.ok(end > start, JSON.stringify(text));
    assert.notEqual(kind, tokens[i - 1]?.kind, JSON.stringify(text));
    at = end;
  }
  assert.equal(at, text.length, JSON.stringify(text));
}

const PIECES = [
  ..."ab -=/~.:'\"`$(){}[]<>|&;!#\\\n\t*?0",
  "$(", "${", "$((", "))", "<(", ">(", "=(", "2>&1", "&&", "||", ";;", "<<<", ">>", "&>", "a=", "a[1]+=",
  "\n", "<<E", "<<-'E'\n", "\nE\n", "#",
  "for ", "if ", "do ", "sudo -u ", "case x in ", "漢", "👩‍👩‍👧", "é", "\ud83d",
];

test("whatever the line, the parts cover it, and none is empty", () => {
  let seed = 7;
  const next = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  for (let i = 0; i < 20_000; i += 1) {
    let text = "";
    for (let n = next(24); n >= 0; n -= 1) text += PIECES[next(PIECES.length)];
    covers(text);
  }
  for (const piece of PIECES) covers(piece.repeat(3000));
});

test("a long line takes no time that could be felt", () => {
  const worst = ["<<a", "<<a\n", "x\n", "git commit -m \"fix $x\" | tee ~/log --a=b; ", "a*(", "`", "\"$(", "("];
  for (const part of worst) {
    const line = part.repeat(Math.ceil(4096 / part.length));
    let best = Infinity;
    for (let i = 0; i < 20; i += 1) {
      const from = performance.now();
      tokenize(line);
      best = Math.min(best, performance.now() - from);
    }
    assert.ok(best < 2, `${best.toFixed(2)} ms for ${part}`);
  }
});

const kinds = (text: string, comments = false): string[] =>
  tokenize(text, { comments })
    .map(({ start, end, kind }) => `${kind}:${text.slice(start, end)}`)
    .filter((part) => !/^text:\s*$/.test(part));

test("each line begins with a command, and a quote goes on over several", () => {
  assert.deepEqual(kinds("ls -l\n  cat x"), ["command:ls", "option:-l", "command:cat", "text: x"]);
  assert.deepEqual(kinds("echo 'a\nb' c"), ["command:echo", "string:'a\nb'", "text: c"]);
  assert.deepEqual(kinds("echo 'a\nb"), ["command:echo", "error:'a\nb"]);
  // Behind a backslash the line goes on.
  assert.deepEqual(kinds("ls \\\n  -l"), ["command:ls", "text: \\\n  ", "option:-l"]);
  assert.deepEqual(kinds("ls # a b\ncat", true), ["command:ls", "comment:# a b", "command:cat"]);
});

test("a text in the lines below a command is no command", () => {
  const text = "cat <<EOF >x\nls -l 'a\nEOF\nls";
  assert.deepEqual(kinds(text).slice(-2), ["string:ls -l 'a\nEOF", "command:ls"]);
  assert.deepEqual(kinds("cat <<-'E F'\na\n\tE F\nls").slice(-2), ["string:a\n\tE F", "command:ls"]);
  // Two of them, one after the other.
  const two = kinds("a <<X; b <<Y\n1\nX\n2\nY\nc");
  assert.deepEqual(two.slice(-2), ["string:1\nX\n2\nY", "command:c"]);
  assert.ok(kinds("cat <<EOF\nls").includes("error:<<"), "it has not ended");
  assert.ok(!kinds("cat <<<EOF\nls").includes("error:<<<"));
});
