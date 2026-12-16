# Disposable acceptance ledger

Requires Git, Bash and Python 3.10+. No packages or secrets are needed locally.
Run `scripts/check.sh` for the passing baseline; `python3 ledger.py` prints 2900.
All orders are synthetic. Discounts should apply per unit: this order should
cost 2700. The baseline intentionally misses the multiple-unit discount case.

See the source repository's `acceptance/README.md` for setup, fixture identifiers,
reset instructions and expected trial outcomes. `fixture-map.json` identifies
GitHub issues after publication.
