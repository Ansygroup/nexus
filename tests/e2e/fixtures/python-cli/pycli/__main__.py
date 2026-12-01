import hashlib, json, sys
def main(argv=None):
    text = " ".join((argv if argv is not None else sys.argv[1:])) or sys.stdin.read()
    print(json.dumps({"sha256": hashlib.sha256(text.encode()).hexdigest()}))
if __name__ == "__main__":
    main()
