import unittest
import urllib.error

from server import verify_bitcoin_payment


class BitcoinPaymentVerificationTests(unittest.TestCase):
    def setUp(self):
        self.transaction = {
            "txid": "a" * 64,
            "status": {"confirmed": True, "block_height": 100, "block_time": 2000},
            "vout": [
                {"scriptpubkey_address": "bc1qexample", "value": 4000},
                {"scriptpubkey_address": "bc1qexample", "value": 6000},
                {"scriptpubkey_address": "bc1qother", "value": 50000},
            ],
        }

    def verify(self, satoshis=10000, min_confirmations=1, not_before=1999, tx=None):
        transaction = self.transaction if tx is None else tx

        def fetch_json(path):
            self.assertEqual(path, "/tx/" + "a" * 64)
            return transaction

        def fetch_text(path):
            self.assertEqual(path, "/blocks/tip/height")
            return "102"

        return verify_bitcoin_payment(
            "a" * 64, "bc1qexample", satoshis, min_confirmations, not_before,
            fetch_json=fetch_json, fetch_text=fetch_text,
        )

    def test_confirms_matching_outputs_and_minimum_confirmations(self):
        result = self.verify(min_confirmations=3)
        self.assertEqual(result, {"valid": True, "confirmations": 3, "receivedSatoshis": 10000})

    def test_rejects_underpayment(self):
        result = self.verify(satoshis=10001)
        self.assertFalse(result["valid"])

    def test_rejects_insufficient_confirmations(self):
        result = self.verify(min_confirmations=4)
        self.assertFalse(result["valid"])

    def test_rejects_transaction_confirmed_before_the_deal(self):
        result = self.verify(not_before=2001)
        self.assertFalse(result["valid"])

    def test_rejects_unconfirmed_transaction(self):
        transaction = {**self.transaction, "status": {"confirmed": False}}
        result = self.verify(tx=transaction)
        self.assertEqual(result, {"valid": False, "confirmations": 0, "receivedSatoshis": 0})

    def test_missing_transaction_is_not_valid(self):
        def fetch_json(_path):
            raise urllib.error.HTTPError("url", 404, "not found", {}, None)

        result = verify_bitcoin_payment(
            "a" * 64, "bc1qexample", 10000, 1,
            1999,
            fetch_json=fetch_json, fetch_text=lambda _path: "102",
        )
        self.assertFalse(result["valid"])


if __name__ == "__main__":
    unittest.main()
