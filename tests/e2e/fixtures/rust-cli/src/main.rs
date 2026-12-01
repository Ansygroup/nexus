fn main() {
    let t: String = std::env::args().skip(1).collect::<Vec<_>>().join(" ");
    println!("{{\"reversed\":{:?}}}", t.chars().rev().collect::<String>());
}
