use strict;
use warnings;
use Test::More;
use lib 'lib';
use Orchize::Invoice qw(invoice_total);

is(
    invoice_total([
        { quantity => 2, unit_price => 12.50 },
        { quantity => 3, unit_price => 4.00 }
    ]),
    37,
    'multiplies quantity by unit price'
);
is(invoice_total([{ quantity => 0, unit_price => 99 }]), 0, 'zero quantity contributes nothing');
is(invoice_total([]), 0, 'empty invoice totals zero');
is(invoice_total(undef), 0, 'undefined invoice totals zero');

done_testing;
