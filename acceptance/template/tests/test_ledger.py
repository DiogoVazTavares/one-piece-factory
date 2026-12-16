import unittest
from ledger import total


class LedgerTests(unittest.TestCase):
    def test_empty(self):
        self.assertEqual(total([]), 0)

    def test_single_unit_discount(self):
        self.assertEqual(total([dict(price_cents=1000, quantity=1, discount_cents=100)]), 900)

    def test_quantity_without_discount(self):
        self.assertEqual(total([dict(price_cents=1000, quantity=3, discount_cents=0)]), 3000)
