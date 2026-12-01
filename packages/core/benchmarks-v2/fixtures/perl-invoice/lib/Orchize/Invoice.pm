package Orchize::Invoice;

use strict;
use warnings;
use Exporter 'import';

our @EXPORT_OK = qw(invoice_total);

sub invoice_total {
    my ($lines) = @_;
    my $total = 0;
    for my $line (@{$lines // []}) {
        $total += $line->{unit_price} // 0;
    }
    return $total;
}

1;
