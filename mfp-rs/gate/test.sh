# Run with sh from the Rust module root.
set -eu
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$(mktemp -d)/target}"
date -u
bca --version
rustc -V
shasum -a 256 "$(command -v bca)" | cut -d' ' -f1
shasum -a 256 gate/*.* gate/src/main.rs gate/exclusions gate/records products
sh gate/check.sh
dir=$(mktemp -d)
mkdir -p "$dir/docs" "$dir/tests" "$dir/evidence"
cp -R gate "$dir"
cp docs/python-engineering-results.md "$dir/docs"
cd "$dir"
: > gate/records
check() { "$CARGO_TARGET_DIR/debug/budget"; }
deny() {
 echo "expect $1"
 if check >"$log" 2>&1; then exit 1; fi
 cat "$log"
 grep -Fq "$1" "$log"
}
# Keep captures outside the scanned tree.
log=$(mktemp)
echo 'fn main() { let answer = 6 * 7; }' > sample.rs
echo sample.rs > products
bca metrics --no-config -O json sample.rs | jq '.metrics|{tokens:.tokens.tokens,halstead:.halstead.length}' | tee "$log"
jq -e '.tokens==13 and .halstead==11' "$log"
echo '#[test] fn dedicated() {}' > tests/listen.rs
echo '#[test] fn measure() {}' > tests/score.rs
shasum -a 256 tests/*.rs > gate/exclusions
check | tee "$log"
grep 'total=13 ' "$log"
mkdir -p app/src
echo 'fn main(){}' > app/src/main.rs
deny 'unregistered app/src/main.rs'
echo app/src/main.rs >> products
check
echo 'mod listen;' >> app/src/main.rs
deny 'unverified module'
echo '#[path="../../tests/listen.rs"] mod listen;' > app/src/main.rs
deny 'unverified module'
echo 'include!("../../tests/listen.rs");' > app/src/main.rs
deny 'unverified indirection'
echo 'fn main(){}' > app/src/main.rs
echo '// @generated' > tests/install.rs
echo 'fn main(){println!("gate");}' >> tests/install.rs
deny 'unregistered tests/install.rs'
echo tests/install.rs >> products
check
echo 'pub fn reusable(){}' >> tests/score.rs
deny 'unreviewed exclusion'
sed -i '' '$d' tests/score.rs
echo 'include!("tests/score.rs");' >> sample.rs
deny 'unverified indirection'
sed -i '' '$d' sample.rs
echo absent.rs >> products
deny 'missing or duplicate product'
sed -i '' '$d' products
echo sample.rs >> products
deny 'missing or duplicate product sample.rs'
sed -i '' '$d' products
ln -s sample.rs untracked.rs
deny 'link or special file untracked.rs'
unlink untracked.rs
echo '// empty' > sample.rs
deny 'unmeasured'
awk 'BEGIN{print "fn f(){";for(i=0;i<34000;i++)print "let x = 1 + 2;";print "}"}' > sample.rs
deny 'over budget'
fake=$(mktemp -d)
orig_path=$PATH
printf '#!%s\nexit 42\n' "$(command -v sh)" > "$fake/bca"
chmod +x "$fake/bca"
(PATH="$fake:$orig_path" deny 'bca failed Some(42)')
printf '#!%s\nif [ "$1" = "--version" ]; then exec "%s" --version; fi\nexit 43\n' "$(command -v sh)" "$(command -v bca)" > "$fake/bca"
(PATH="$fake:$orig_path" deny 'bca failed Some(43)')
printf '#!%s\nif [ "$1" = "--version" ]; then exec "%s" --version; fi\necho "{}"\n' "$(command -v sh)" "$(command -v bca)" > "$fake/bca"
(PATH="$fake:$orig_path" deny 'assertion')
echo 'fn main(){}' > sample.rs
echo 'not registered' > evidence/new.txt
deny 'unregistered evidence/new.txt'
echo evidence/new.txt > gate/records
deny 'invalid record'
mv evidence/new.txt docs/new.md
echo docs/new.md > gate/records
check
echo 'mod score;' >> tests/install.rs
deny 'unverified module'
sed -i '' '$d' tests/install.rs
echo 'pub fn reusable(){}' >> tests/score.rs
shasum -a 256 tests/*.rs > gate/exclusions
deny 'changed exclusion policy'
echo PASS
